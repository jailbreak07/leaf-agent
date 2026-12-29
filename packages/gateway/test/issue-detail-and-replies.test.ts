import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  KernelClient,
  openKernelDb,
  startKernel,
  KernelServer,
  type KernelDb,
  type WakeupEvent,
} from '../../kernel/src/index.ts';
import { ownerInboxSqlPredicate } from '../../platform/src/index.ts';
import { buildOwnerVisibleIssueRepliesWhere, queryOwnerLeftRail, type WireIssue } from '../../store/src/index.ts';
import { GatewayRoStore, GatewayServer } from '../src/index.ts';
import { buildCompatBootstrap, buildCompatSyncResponse } from '../src/routes/sync-vnext-compat.ts';
import { extractIssueArtifactTabs, toCompatIssueSummary } from '../src/routes/sync-vnext-mappers.ts';
import { sleep } from './helpers/async.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack, type GatewayStackHandle } from './helpers/stack.ts';
import { makeTmpEnv } from './helpers/tmp.ts';

function openStorePair(prefix: string): {
  dir: string;
  dbPath: string;
  tracesDir: string;
  writer: KernelDb;
  ro: GatewayRoStore;
  close: () => void;
} {
  const { dir, dbPath, tracesDir } = makeTmpEnv(prefix);
  const writer = openKernelDb(dbPath);
  const ro = new GatewayRoStore({ dbPath, tracesDir });
  return {
    dir,
    dbPath,
    tracesDir,
    writer,
    ro,
    close: () => {
      ro.close();
      writer.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function assertUsesInboxRefIndex(db: KernelDb, sql: string, params: Array<string | number>, label: string): void {
  const plan = (db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
    .map((r) => r.detail)
    .join('\n');
  assert.match(plan, /SEARCH inbox USING INDEX idx_inbox_ref_id/, `${label} must use idx_inbox_ref_id:\n${plan}`);
  assert.doesNotMatch(plan, /\bSCAN\s+inbox\b/i, `${label} must never full-SCAN inbox:\n${plan}`);
}

describe('Gateway Issue Lifecycle, Flat-Tree Wakeup & Living Spec Meta', () => {
  it('wakes created_by + participants (and falls back to root) on flat-tree issues (project_id=null) for approve/reject/say', async () => {
    const stack = await startGatewayStack({
      prefix: 'leaf-i3500-gw-flat-',
      kernelOptions: { groupCommitMs: 2 },
      seed: (db) => {
        const now = Date.now();
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
             VALUES ('root', 'root', 'Master', 'idle', -1, 0, ?),
                    ('w-creator', 'worker', 'CreatorWorker', 'idle', -1, 0, ?),
                    ('w-peer', 'worker', 'PeerWorker', 'idle', -1, 0, ?)`,
          )
          .run(now, now, now);
      },
      gatewayOptions: { authPassphrase: 'owner-secret', editorToken: 'editor-secret' },
    });
    const ownerHeaders = { Authorization: 'Bearer owner-secret' };
    const editorHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer editor-secret' };

    try {
      const c1 = await postJson(
        `${stack.baseUrl}/api/issues`,
        {
          id: 'I-flat-1',
          num: 101,
          title: 'Flat tree approval checkpoint',
          status: 'doing',
          project_id: null,
          assignee_id: 'root',
          created_by: 'w-creator',
          participants: ['w-peer'],
        },
        ownerHeaders,
      );
      assert.equal(c1.status, 201);
      await stack.gateway.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'root',
        kind: 'issue_say',
        refId: 'I-flat-1',
        needsReply: true,
        payload: { issueId: 'I-flat-1', text: 'Please review flat-tree checkpoint' },
      });
      const issue1 = ((await fetchJson(`${stack.baseUrl}/api/issues/I-flat-1`, { headers: ownerHeaders })).body.issue) as Record<string, unknown>;
      assert.equal(issue1.status, 'doing');
      assert.equal(issue1.created_by, 'w-creator');
      assert.equal(issue1.owner_signal, 'needs_decision');
      assert.deepEqual(issue1.participants, ['w-peer']);

      // Retired /api/issues/:id/reject returns 404; Owner replies via /api/issues/:id/say
      const rejRetired = await postJson(`${stack.baseUrl}/api/issues/I-flat-1/reject`, { text: 'retired' }, ownerHeaders);
      assert.equal(rejRetired.status, 404);

      const say1 = await postJson(`${stack.baseUrl}/api/issues/I-flat-1/say`, { text: 'Please add rollback plan' }, ownerHeaders);
      assert.equal(say1.status, 200);
      const say1Input = say1.body.input as Record<string, unknown>;
      assert.equal(say1Input.targetActorId, 'root');
      assert.equal(say1Input.ccActorIds, undefined);

      // Editor is blocked from mutating owner-assigned/approval-gated issue; Owner hands off, then closes cleanly
      const editorBlocked = await fetchJson(`${stack.baseUrl}/api/issues/I-flat-1`, {
        method: 'PUT',
        headers: editorHeaders,
        body: JSON.stringify({ assignee_id: 'w-creator' }),
      });
      assert.equal(editorBlocked.status, 403);

      const ownerHandoff = await fetchJson(`${stack.baseUrl}/api/issues/I-flat-1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...ownerHeaders },
        body: JSON.stringify({ body: 'Added rollback plan.', status: 'doing', assignee_id: 'w-creator' }),
      });
      assert.equal(ownerHandoff.status, 200);

      const finalClose = await postJson(`${stack.baseUrl}/api/issues/I-flat-1/close`, { result: 'Deployed and verified' }, ownerHeaders);
      assert.equal(finalClose.status, 200);
      assert.equal((finalClose.body.issue as Record<string, unknown>).status, 'done');

      // Flat-tree issue with created_by='user' and project_id=null -> /say falls back to 'root'
      const c2 = await postJson(
        `${stack.baseUrl}/api/issues`,
        { id: 'I-flat-root', num: 102, title: 'Owner filed flat issue', project_id: null, assignee_id: 'root', created_by: 'user' },
        ownerHeaders,
      );
      assert.equal(c2.status, 201);
      const sayRoot = await postJson(`${stack.baseUrl}/api/issues/I-flat-root/say`, { text: 'Go ahead Master' }, ownerHeaders);
      assert.equal(sayRoot.status, 200);
      assert.equal((sayRoot.body.input as Record<string, unknown>).targetActorId, 'root');

      const c3 = await postJson(
        `${stack.baseUrl}/api/issues`,
        { id: 'I-question-1', num: 103, title: 'Please log into staging', status: 'doing', assignee_id: 'root', created_by: 'w-creator' },
        ownerHeaders,
      );
      assert.equal(c3.status, 201);
      await stack.gateway.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'root',
        kind: 'issue_say',
        refId: 'I-question-1',
        needsReply: true,
        payload: { issueId: 'I-question-1', text: 'Please log into staging' },
      });
      const qIssue = c3.body.issue as Record<string, unknown>;

      const boot = await fetchJson(`${stack.baseUrl}/api/bootstrap`, { headers: ownerHeaders });
      assert.equal(boot.status, 200);
      const bootQ = (boot.body.openIssues as Array<Record<string, unknown>>).find((i) => i.id === 'I-question-1');
      assert.ok(bootQ);
      assert.equal(bootQ.ownerSignal, 'needs_decision');
    } finally {
      await stack.cleanup();
    }
  });

  it('Living Spec meta: create stamps bodyUpdatedAt, say leaves it, body update refreshes it and clears aligning; mapper passes both through', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3530-');
    const socketPath = path.join(dir, 'kernel.sock');
    const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    const client = new KernelClient(socketPath);
    await client.connect();
    const readIssue = () => {
      const row = kernel.db.raw.prepare(`SELECT * FROM issues WHERE id = 'I9001'`).get() as Record<string, unknown>;
      return { row, meta: JSON.parse(String(row.meta)) as Record<string, unknown> };
    };
    try {
      await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle' } });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I9001', num: 9001, title: 'Spec', body: 'v1', assigneeId: 'root', meta: { specState: 'aligning' } },
      });
      const created = readIssue();
      assert.equal(typeof created.meta.bodyUpdatedAt, 'number');
      assert.equal(created.meta.specState, 'aligning');
      const t0 = created.meta.bodyUpdatedAt as number;

      await sleep(10);
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'root', senderId: 'user', kind: 'issue_say', refId: 'I9001', payload: { text: 'comment' } },
      });
      const afterSay = readIssue();
      assert.ok(Number(afterSay.row.updated_at) > t0, 'issue_say touches updated_at');
      assert.equal(afterSay.meta.bodyUpdatedAt, t0, 'issue_say must not move bodyUpdatedAt');
      assert.equal(afterSay.meta.specState, 'aligning');

      await sleep(10);
      await client.request({ op: 'issue.update', issue: { id: 'I9001', priority: 1, body: 'v1' } });
      assert.equal(readIssue().meta.bodyUpdatedAt, t0);
      assert.equal(readIssue().meta.specState, 'aligning');

      await sleep(10);
      await client.request({ op: 'issue.update', issue: { id: 'I9001', body: 'v2' } });
      const revised = readIssue();
      assert.ok((revised.meta.bodyUpdatedAt as number) > t0, 'body change refreshes bodyUpdatedAt');
      assert.equal('specState' in revised.meta, false, 'aligning auto-cleared on body revision');

      await client.request({ op: 'issue.update', issue: { id: 'I9001', meta: { ...revised.meta, specState: 'aligning' } } });
      const rmwBase = readIssue().meta;
      assert.equal(rmwBase.bodyUpdatedAt, revised.meta.bodyUpdatedAt, 'meta-only update keeps the stamp');
      await sleep(10);
      await client.request({ op: 'issue.update', issue: { id: 'I9001', body: 'v3', meta: { ...rmwBase, result: 'r' } } });
      const rmw = readIssue();
      assert.ok((rmw.meta.bodyUpdatedAt as number) > (rmwBase.bodyUpdatedAt as number), 'RMW body edit refreshes bodyUpdatedAt');
      assert.equal('specState' in rmw.meta, false, 'RMW body edit auto-clears echoed aligning');
      assert.equal(rmw.meta.result, 'r');

      const before = rmw.meta.bodyUpdatedAt as number;
      for (const bad of ['abc', null, -5, Date.now() + 86_400_000]) {
        await client.request({ op: 'issue.update', issue: { id: 'I9001', meta: { ...readIssue().meta, bodyUpdatedAt: bad } } });
        assert.equal(readIssue().meta.bodyUpdatedAt, before, `meta-only invalid stamp ${String(bad)} keeps old value`);
      }
      await sleep(10);
      await client.request({ op: 'issue.update', issue: { id: 'I9001', body: 'v4', meta: { ...readIssue().meta, bodyUpdatedAt: 'abc' } } });
      assert.ok((readIssue().meta.bodyUpdatedAt as number) > before, 'body edit with invalid stamp falls back to now');
      await client.request({ op: 'issue.create', issue: { id: 'I9002', num: 9002, title: 'Bad', body: 'b', assigneeId: 'root', meta: { bodyUpdatedAt: -1 } } });
      const badCreate = JSON.parse(String((kernel.db.raw.prepare(`SELECT meta FROM issues WHERE id = 'I9002'`).get() as { meta: string }).meta));
      assert.ok(badCreate.bodyUpdatedAt > 0, 'create rejects invalid stamp and falls back to now');

      await client.request({ op: 'issue.update', issue: { id: 'I9001', meta: { ...readIssue().meta, specState: 'aligning' } } });
      await client.request({ op: 'issue.update', issue: { id: 'I9001', body: 'v5', meta: { ...readIssue().meta, specState: 'locked' } } });
      assert.equal(readIssue().meta.specState, 'locked');
      await client.request({ op: 'issue.update', issue: { id: 'I9001', meta: { ...readIssue().meta, specState: 'aligning' } } });
      const explicit = readIssue();
      assert.equal(explicit.meta.specState, 'aligning');
      assert.equal(typeof explicit.meta.bodyUpdatedAt, 'number');

      const summary = toCompatIssueSummary({ ...explicit.row, meta: explicit.meta } as never);
      const slim = summary.meta as Record<string, unknown>;
      assert.equal(slim.bodyUpdatedAt, explicit.meta.bodyUpdatedAt);
      assert.equal(slim.specState, 'aligning');
    } finally {
      await client.close();
      await kernel.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('IssuesStore.getIssueDetail Replies Windowing, Owner Visibility & Consistency Signals', () => {
  it('returns the newest replies in ascending order with exact repliesTotal, repliesTruncated, ownerReplies, and repliesLimit=20|200', () => {
    const pair = openStorePair('leaf-i3666-replies-');
    try {
      const baseTs = 1_750_000_000_000;
      const totalVisibleReplies = 150;
      let expectedLiveOwnerReplies = 0;

      pair.writer.inTransaction(() => {
        const insActor = pair.writer.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
        );
        insActor.run('root', 'root', 'Root', null, null, baseTs);
        insActor.run('proj1', 'worker', 'Project 1', 'root', null, baseTs);
        insActor.run('worker1', 'worker', 'Worker 1', 'proj1', 'proj1', baseTs);

        const insIssue = pair.writer.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, 'Body', 'doing', ?, 'worker1', NULL, ?, ?, ?)`,
        );
        insIssue.run('I3666', 3666, 'High-volume issue replies', 1, baseTs, baseTs, JSON.stringify({ ownerReplies: 2 }));
        insIssue.run('I3667', 3667, 'Boundary 100 replies issue', 2, baseTs, baseTs, '{}');

        const insInbox = pair.writer.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?)`,
        );

        for (let i = 1; i <= totalVisibleReplies; i += 1) {
          const ts = baseTs + i * 1000;
          const isConsoleOwner = i % 10 === 1;
          const isImOwner = i % 25 === 0;
          const senderId = isConsoleOwner ? 'user' : isImOwner ? 'im:tg:42' : 'worker1';
          const targetId = isConsoleOwner || isImOwner ? 'worker1' : 'user';
          const kind = isConsoleOwner || isImOwner ? 'issue_say' : 'report';
          if (isConsoleOwner || isImOwner) expectedLiveOwnerReplies += 1;
          insInbox.run(targetId, senderId, kind, 'I3666', JSON.stringify({ text: `reply-${i}` }), ts, ts, ts);
        }

        insInbox.run('worker1', 'user', 'issue.read', 'I3666', JSON.stringify({ text: 'read-receipt' }), baseTs + 900_000, baseTs + 900_000, baseTs + 900_000);
        insInbox.run('root', 'user', 'issue_say', 'I3666', JSON.stringify({ text: 'cc-copy', cc: 1 }), baseTs + 901_000, baseTs + 901_000, baseTs + 901_000);

        for (let i = 1; i <= 100; i += 1) {
          const ts = baseTs + i * 1000;
          insInbox.run('user', 'worker1', 'report', 'I3667', JSON.stringify({ text: `b-${i}` }), ts, ts, ts);
        }
      });

      assert.equal(expectedLiveOwnerReplies, 21);
      const expectedOwnerReplies = 2 + expectedLiveOwnerReplies;

      const dDefault = pair.ro.getIssueDetail('I3666');
      assert.ok(dDefault);
      assert.equal(dDefault.replies.length, 100);
      assert.equal(dDefault.replies[0]!.text, 'reply-51');
      assert.equal(dDefault.replies[99]!.text, 'reply-150');
      for (let i = 1; i < dDefault.replies.length; i += 1) {
        const current = dDefault.replies[i]!.seq;
        const previous = dDefault.replies[i - 1]!.seq;
        assert.ok(typeof current === 'number' && typeof previous === 'number' && current > previous, 'default replies must be ordered by seq ASC');
      }
      assert.equal(dDefault.repliesTotal, 150);
      assert.equal(dDefault.repliesTruncated, true);
      assert.equal(dDefault.ownerReplies, expectedOwnerReplies);

      const d20 = pair.ro.getIssueDetail('I3666', { repliesLimit: 20 });
      assert.ok(d20);
      assert.equal(d20.replies.length, 20);
      assert.equal(d20.replies[0]!.text, 'reply-131');
      assert.equal(d20.replies[19]!.text, 'reply-150');
      assert.equal(d20.repliesTotal, 150);
      assert.equal(d20.repliesTruncated, true);
      assert.equal(d20.ownerReplies, expectedOwnerReplies);

      const d200 = pair.ro.getIssueDetail('I3666', { repliesLimit: 200 });
      assert.ok(d200);
      assert.equal(d200.replies.length, 150);
      assert.equal(d200.replies[0]!.text, 'reply-1');
      assert.equal(d200.replies[149]!.text, 'reply-150');
      assert.equal(d200.repliesTotal, 150);
      assert.equal(d200.repliesTruncated, undefined);
      assert.equal(d200.ownerReplies, expectedOwnerReplies);

      for (const detail of [pair.ro.getIssueDetail('I3666', { repliesMode: 'none' }), pair.ro.getIssueDetail('I3666', { repliesLimit: 0 })]) {
        assert.ok(detail);
        assert.equal(detail.replies.length, 0);
        assert.equal(detail.repliesTotal, 150);
        assert.equal(detail.repliesTruncated, true);
        assert.equal(detail.ownerReplies, expectedOwnerReplies);
      }

      const dSummary = pair.ro.getIssueDetail('I3666', { repliesMode: 'summary', repliesLimit: 20 });
      assert.ok(dSummary);
      assert.equal(dSummary.replies.length, 20);
      assert.equal(dSummary.replies[0]!.seq, d20.replies[0]!.seq);
      assert.equal(dSummary.replies[19]!.seq, d20.replies[19]!.seq);
      assert.equal(dSummary.replies[0]!.text, undefined);
      assert.equal(dSummary.repliesTotal, 150);
      assert.equal(dSummary.repliesTruncated, true);
      assert.equal(dSummary.ownerReplies, expectedOwnerReplies);

      const d100 = pair.ro.getIssueDetail('I3667');
      assert.ok(d100);
      assert.equal(d100.replies.length, 100);
      assert.equal(d100.replies[0]!.text, 'b-1');
      assert.equal(d100.replies[99]!.text, 'b-100');
      assert.equal(d100.repliesTotal, 100);
      assert.equal(d100.repliesTruncated, undefined);

      pair.writer.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('user', 'worker1', 'report', 'I3667', ?, 'normal', ?, ?, ?)`,
        )
        .run(JSON.stringify({ text: 'b-101' }), baseTs + 200_000, baseTs + 200_000, baseTs + 200_000);

      const d101 = pair.ro.getIssueDetail('I3667');
      assert.ok(d101);
      assert.equal(d101.replies.length, 100);
      assert.equal(d101.replies[0]!.text, 'b-2');
      assert.equal(d101.replies[99]!.text, 'b-101');
      assert.equal(d101.repliesTotal, 101);
      assert.equal(d101.repliesTruncated, true);

      const issueRepliesWhere = `ref_id IS NOT NULL AND ref_id = ? AND kind != 'issue.read'
         AND (NOT json_valid(payload) OR COALESCE(json_extract(payload, '$.cc'), 0) != 1)`;
      assertUsesInboxRefIndex(
        pair.writer,
        `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, drained_at, created_at
         FROM inbox WHERE ${issueRepliesWhere} ORDER BY seq DESC LIMIT ?`,
        ['I3666', 101],
        'window plan',
      );
      assertUsesInboxRefIndex(
        pair.writer,
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN ${ownerInboxSqlPredicate()} THEN 1 ELSE 0 END), 0) AS owner_total
         FROM inbox WHERE ${issueRepliesWhere}`,
        ['I3666'],
        'count plan',
      );
    } finally {
      pair.close();
    }
  });

  it('excludes internal agent/worker/project messages across replies, repliesTotal, ownerReplies, and repliesMode=none replyMeta while keeping all Owner-facing messages', () => {
    const pair = openStorePair('leaf-i3717-issue-replies-');
    try {
      const baseTs = 1_765_000_000_000;
      const workerA = 'del-sim-review-1234abcd';
      const workerB = 'del-sim-helper-99aa11bb';

      pair.writer.inTransaction(() => {
        const insActor = pair.writer.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
        );
        insActor.run('agent1', 'root', 'Master', null, null, baseTs);
        insActor.run('proj1', 'worker', 'Project 1', 'agent1', null, baseTs);
        insActor.run(workerA, 'worker', 'Worker A', 'agent1', 'proj1', baseTs);
        insActor.run(workerB, 'worker', 'Worker B', 'proj1', 'proj1', baseTs);

        pair.writer.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
             VALUES ('I727', 727, 'Owner visibility test', 'Body', 'doing', 1, 'agent1', NULL, ?, ?, ?)`,
          )
          .run(baseTs, baseTs, JSON.stringify({ bodyUpdatedAt: baseTs }));

        const insInbox = pair.writer.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES (?, ?, ?, 'I727', ?, 'normal', ?, ?, ?)`,
        );

        let ts = baseTs + 1_000;
        const post = (target: string, sender: string, kind: string, payload: Record<string, unknown>) => {
          ts += 1_000;
          insInbox.run(target, sender, kind, JSON.stringify(payload), ts, ts, ts);
        };

        // Excluded internal/synthetic/cc rows
        post(workerA, 'agent1', 'message', { text: 'LEAK_1: agent1 -> worker message (seq 85681 repro)' });
        post('agent1', workerA, 'issue_say', { text: 'LEAK_2: worker -> agent1 issue_say' });
        post('agent1', workerA, 'message', { text: 'LEAK_3: worker -> agent1 message' });
        post(workerA, 'agent1', 'delegate', { text: 'LEAK_4: agent1 -> worker delegate' });
        post(workerB, workerA, 'message', { text: 'LEAK_5: workerA -> workerB peer message' });
        post(workerA, 'proj1', 'issue_say', { text: 'LEAK_6: proj1 -> worker issue_say' });
        post('agent1', 'user', 'issue.read', { text: 'LEAK_7: quiet issue.read ack' });
        post('agent1', 'user', 'issue_say', { text: 'LEAK_8: silent cc copy', cc: 1 });
        post('user', 'harness', 'wait.satisfied', { text: 'LEAK_9: synthetic wait.satisfied' });

        // Included Owner-facing rows
        post('agent1', 'user', 'issue_say', { text: 'KEEP_1: Console Owner -> agent1 issue_say' });
        post('agent1', 'im:feishu:ou_owner_987', 'issue_say', { text: 'KEEP_2: Feishu IM Owner -> agent1 issue_say' });
        post('agent1', 'owner', 'user_message', { text: 'KEEP_3: owner alias -> agent1 user_message' });
        post('user', 'agent1', 'issue_say', { text: 'KEEP_4: agent1 -> user issue_say' });
        post('user', 'agent1', 'message', { text: 'KEEP_5: agent1 -> user message' });
        post('user', 'system', 'alert', { text: 'KEEP_6: system -> user alert' });
      });

      const detail = pair.ro.getIssueDetail('I727');
      assert.ok(detail);
      assert.equal(detail.replies.length, 6);
      assert.equal(detail.repliesTotal, 6);
      assert.equal(detail.ownerReplies, 3);

      const texts = detail.replies.map((r) => r.text);
      assert.deepEqual(texts, [
        'KEEP_1: Console Owner -> agent1 issue_say',
        'KEEP_2: Feishu IM Owner -> agent1 issue_say',
        'KEEP_3: owner alias -> agent1 user_message',
        'KEEP_4: agent1 -> user issue_say',
        'KEEP_5: agent1 -> user message',
        'KEEP_6: system -> user alert',
      ]);
      for (const text of texts) {
        assert.equal(text.includes('LEAK_'), false, `internal row leaked into replies: ${text}`);
      }

      const detailNone = pair.ro.getIssueDetail('I727', { repliesMode: 'none' });
      assert.ok(detailNone);
      assert.equal(detailNone.replies.length, 0);
      assert.equal(detailNone.repliesTotal, 6);
      assert.equal(detailNone.ownerReplies, 3);
      assert.equal(detailNone.replyMeta?.length, 6);

      const whereSql = buildOwnerVisibleIssueRepliesWhere();
      const queries: Array<[string, string, Array<string | number>]> = [
        [
          'stmtIssueReplies',
          `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, drained_at, created_at
           FROM inbox WHERE ${whereSql} ORDER BY seq DESC LIMIT ?`,
          ['I727', 101],
        ],
        [
          'stmtIssueReplyCounts',
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN ${ownerInboxSqlPredicate()} THEN 1 ELSE 0 END), 0) AS owner_total
           FROM inbox WHERE ${whereSql}`,
          ['I727'],
        ],
        [
          'stmtIssueReplyMeta',
          `SELECT seq, target_actor_id, sender_id, kind, created_at
           FROM inbox WHERE ${whereSql} AND created_at > ? ORDER BY seq ASC LIMIT 500`,
          ['I727', baseTs],
        ],
      ];
      for (const phase of ['pre-ANALYZE', 'post-ANALYZE']) {
        if (phase === 'post-ANALYZE') pair.writer.raw.exec('ANALYZE');
        for (const [name, sql, params] of queries) {
          assertUsesInboxRefIndex(pair.writer, sql, params, `[${phase}] ${name}`);
        }
      }
    } finally {
      pair.close();
    }
  });

  it('exposes bodyUpdatedAt, latestCloseAt, attachment fileMtime, and unsyncedReplyArtifacts in both full and none reply modes', () => {
    const pair = openStorePair('leaf-i4172-gw-');
    try {
      const delivDir = path.join(pair.dir, 'deliverables', 'I4172');
      fs.mkdirSync(delivDir, { recursive: true });
      const oldFile = path.join(delivDir, 'old-spec.md');
      const replyFile = path.join(delivDir, 'final-v2.md');
      fs.writeFileSync(oldFile, '# Old Spec\n', 'utf8');
      fs.writeFileSync(replyFile, '# Final V2\n', 'utf8');
      const oldMtimeSec = Math.floor((Date.now() - 2 * 60 * 60 * 1000) / 1000);
      const replyMtimeSec = Math.floor((Date.now() - 60 * 1000) / 1000);
      fs.utimesSync(oldFile, oldMtimeSec, oldMtimeSec);
      fs.utimesSync(replyFile, replyMtimeSec, replyMtimeSec);
      const expectedOldMtime = Math.floor(fs.lstatSync(oldFile).mtimeMs);
      const expectedReplyMtime = Math.floor(fs.lstatSync(replyFile).mtimeMs);

      const bodyTs = Date.now() - 30 * 60 * 1000;
      const replyTs = bodyTs + 5 * 60 * 1000;
      const closeTs = bodyTs + 10 * 60 * 1000;

      pair.writer.raw.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', 1000)`).run();
      pair.writer.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
           VALUES ('I4172', 4172, 'Stage alignment', ?, 'done', 2, 'agent1', ?, ?, ?, ?)`,
        )
        .run('Body embeds old file:\n\n![[deliverables/I4172/old-spec.md]]\n', bodyTs - 1000, closeTs, bodyTs - 1000, JSON.stringify({ bodyUpdatedAt: bodyTs, result: 'stale legacy meta.result' }));
      pair.writer.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
           VALUES ('I4173', 4173, 'Legacy no bodyUpdatedAt', 'Legacy body', 'todo', 2, 'agent1', 1000, 2000, 1000, '{}')`,
        )
        .run();
      pair.writer.raw
        .prepare(`INSERT INTO issue_close_events (issue_id, status, summary, closed_by, inbox_seq, created_at) VALUES ('I4172', 'done', 'Canonical close summary', 'agent1', NULL, ?)`)
        .run(closeTs);
      pair.writer.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, created_at, deliver_at) VALUES ('user', 'agent1', 'issue_say', 'I4172', ?, ?, 0)`)
        .run(JSON.stringify({ text: 'Repeat body file:\n![[deliverables/I4172/old-spec.md]]\n\nNew unsynced file:\n![[deliverables/I4172/final-v2.md]]' }), replyTs);
      pair.writer.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, created_at, deliver_at) VALUES ('user', 'agent1', 'issue.closed', 'I4172', ?, ?, 0)`)
        .run(JSON.stringify({ text: '![[deliverables/I4172/close-only.md]]' }), closeTs);

      const workFileRoots = [pair.dir];
      const fullDetail = pair.ro.getIssueDetail('I4172', { repliesMode: 'full', workFileRoots });
      assert.ok(fullDetail);
      assert.equal(fullDetail.bodyUpdatedAt, bodyTs);
      assert.equal(fullDetail.latestCloseAt, closeTs);
      assert.equal(fullDetail.artifactTabs.length, 1);
      assert.equal(fullDetail.artifactTabs[0]?.path, 'deliverables/I4172/old-spec.md');
      assert.equal(fullDetail.artifactTabs[0]?.fileMtime, expectedOldMtime);
      assert.equal(fullDetail.files?.[0]?.fileMtime, expectedOldMtime);
      assert.equal(fullDetail.unsyncedReplyArtifacts.length, 1);
      assert.equal(fullDetail.unsyncedReplyArtifacts[0]?.path, 'deliverables/I4172/final-v2.md');
      assert.equal(fullDetail.unsyncedReplyArtifacts[0]?.fileMtime, expectedReplyMtime);
      assert.equal(fullDetail.unsyncedReplyArtifacts[0]?.replyAt, replyTs);

      const noneDetail = pair.ro.getIssueDetail('I4172', { repliesMode: 'none', workFileRoots });
      assert.ok(noneDetail);
      assert.equal(noneDetail.bodyUpdatedAt, bodyTs);
      assert.equal(noneDetail.latestCloseAt, closeTs);
      assert.equal(noneDetail.unsyncedReplyArtifacts.length, 1);
      assert.equal(noneDetail.unsyncedReplyArtifacts[0]?.path, 'deliverables/I4172/final-v2.md');
      assert.equal(noneDetail.unsyncedReplyArtifacts[0]?.fileMtime, expectedReplyMtime);

      const legacyDetail = pair.ro.getIssueDetail('I4173', { repliesMode: 'none', workFileRoots });
      assert.ok(legacyDetail);
      assert.equal(legacyDetail.bodyUpdatedAt, null, 'missing meta.bodyUpdatedAt must surface explicitly as null');
      assert.equal(legacyDetail.latestCloseAt, null);
      assert.deepEqual(legacyDetail.unsyncedReplyArtifacts, []);
    } finally {
      pair.close();
    }
  });

  it('extractIssueArtifactTabs & bootstrap list mapping resolve result via resolveCanonicalIssueResult', () => {
    const baseIssue = {
      id: 'I4172',
      num: 4172,
      title: 'Canonical result',
      body: 'Body without embeds',
      status: 'done',
      priority: 2,
      created_at: 1000,
      updated_at: 2000,
      meta: { result: 'Legacy ![[deliverables/I4172/stale-meta.md]]' },
      sources: [],
    } as unknown as WireIssue;

    assert.deepEqual(
      extractIssueArtifactTabs(baseIssue, undefined, 0, undefined, { summary: 'Final ![[deliverables/I4172/canonical-final.md]]' }).map((t) => t.path),
      ['deliverables/I4172/canonical-final.md'],
    );
    assert.deepEqual(extractIssueArtifactTabs(baseIssue, undefined, 0, undefined, { summary: '' }), []);
    assert.deepEqual(
      extractIssueArtifactTabs(baseIssue, undefined, 0, undefined, null).map((t) => t.path),
      ['deliverables/I4172/stale-meta.md'],
    );

    const pair = openStorePair('leaf-i4172-boot-');
    try {
      pair.writer.raw.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', 1000)`).run();
      pair.writer.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
           VALUES ('I4172', 4172, 'Closed with canonical summary', 'Body', 'done', 2, 'agent1', 1000, 2000, 1000, ?)`,
        )
        .run(JSON.stringify({ result: 'Stale ![[deliverables/I4172/stale.md]]' }));
      pair.writer.raw
        .prepare(`INSERT INTO issue_close_events (issue_id, status, summary, closed_by, inbox_seq, created_at) VALUES ('I4172', 'done', 'Canonical ![[deliverables/I4172/final.md]]', 'agent1', NULL, 2000)`)
        .run();
      const boot = buildCompatBootstrap(pair.ro, { includeClosed: true });
      const mapped = (boot.openIssues as Array<{ id: string; artifactTabs?: Array<{ path?: string }> }>).find((i) => i.id === 'I4172');
      assert.ok(mapped);
      assert.deepEqual((mapped.artifactTabs ?? []).map((t) => t.path), ['deliverables/I4172/final.md']);
    } finally {
      pair.close();
    }
  });
});

describe('Gateway Issue Read-State, Owner Request Auto-Resolve & Reply Dedup/Idempotency', () => {
  let stack: GatewayStackHandle;
  let kernelClient: KernelClient;

  beforeEach(async () => {
    stack = await startGatewayStack({
      prefix: 'leaf-i3750-gw-',
      kernelOptions: { groupCommitMs: 1, walCheckpointIntervalMs: 0 },
    });
    kernelClient = new KernelClient(stack.socketPath);
    await kernelClient.connect();
    await kernelClient.request({
      op: 'actor.upsert',
      actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: stack.dir },
    });
    await kernelClient.request({
      op: 'actor.upsert',
      actor: { id: 'worker-1', kind: 'worker', name: 'Worker 1', parentId: 'agent1', status: 'idle', workDir: stack.dir },
    });
  });

  afterEach(async () => {
    await kernelClient.close().catch(() => {});
    await stack.cleanup();
  });

  it('POST /api/issues/:id/read with { clearManualUnread: true } advances lastReadSeq + lastReadAt and clears unread dot across bootstrap, sync, and detail', async () => {
    await kernelClient.request({
      op: 'issue.create',
      issue: { id: 'I3751', num: 3751, title: 'Unread reply issue', createdBy: 'user', assigneeId: 'agent1' },
    });
    const reply1 = await kernelClient.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I3751', ownerSignal: 'notify', payload: { issueId: 'I3751', text: 'First unread update' } },
    });

    await kernelClient.request({
      op: 'issue.create',
      issue: { id: 'I3752', num: 3752, title: 'Manual unread + unread reply', createdBy: 'user', assigneeId: 'agent1' },
    });
    const reply2 = await kernelClient.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I3752', ownerSignal: 'notify', payload: { issueId: 'I3752', text: 'Second unread update' } },
    });
    const unreadRes = await postJson(`${stack.baseUrl}/api/issues/I3752/unread`, {});
    assert.equal(unreadRes.status, 200);
    assert.equal(unreadRes.body.manualUnread, true);

    await kernelClient.request({
      op: 'issue.create',
      issue: { id: 'I3753', num: 3753, title: 'Field-only needs_decision without messages', createdBy: 'agent1', exposeToOwner: true, ownerSignal: 'needs_decision' },
    });

    const bootBefore = await fetchJson(`${stack.baseUrl}/api/bootstrap`);
    assert.equal(bootBefore.status, 200);
    const syncCursorBefore = Number(bootBefore.body.syncSeq ?? bootBefore.body.seq ?? 0);

    for (const id of ['I3751', 'I3752', 'I3753']) {
      const readRes = await postJson(`${stack.baseUrl}/api/issues/${id}/read`, { clearManualUnread: true });
      assert.equal(readRes.status, 200);
      assert.equal(readRes.body.manualUnread, false, `${id}: manualUnread must be false`);
      assert.equal(readRes.body.latestUnreadSeq, 0, `${id}: latestUnreadSeq must clear to 0`);
      assert.equal(readRes.body.hasUnseenDelayed, false, `${id}: hasUnseenDelayed must be false`);
      if (id === 'I3753') assert.equal(readRes.body.ownerSignal, 'needs_decision', `${id}: ownerSignal must remain pending`);
      assert.ok(Number(readRes.body.lastReadAt ?? 0) > 0, `${id}: lastReadAt must advance when clearManualUnread: true is sent`);
    }

    for (const [label, seq] of [['I3751', reply1.inboxSeq], ['I3752', reply2.inboxSeq]] as const) {
      const seen = stack.db.raw.prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`).get(seq) as { console_seen_at: number | null };
      assert.ok(seen.console_seen_at !== null && seen.console_seen_at > 0, `${label} inbox row must be marked console_seen_at`);
    }

    const bootAfter = await fetchJson(`${stack.baseUrl}/api/bootstrap`);
    assert.equal(bootAfter.status, 200);
    const byId = new Map(((bootAfter.body.openIssues as Array<Record<string, unknown>>) ?? []).map((it) => [String(it.id), it]));

    for (const [id, seq] of [['I3751', reply1.inboxSeq], ['I3752', reply2.inboxSeq]] as const) {
      const b = byId.get(id)!;
      assert.equal(b.manualUnread, false);
      assert.equal(b.latestUnreadSeq, 0);
      assert.ok(Number(b.lastReadSeq) >= seq, `${id} lastReadSeq must cover reply`);
      assert.ok(Number(b.lastReadAt) > 0);
    }
    const b3 = byId.get('I3753')!;
    assert.equal(b3.manualUnread, false);
    assert.equal(b3.ownerSignal, 'needs_decision', 'I3753 field-only needs_decision must remain pending after mark read');
    assert.ok(Number(b3.lastReadAt) >= Number(b3.notifyAt ?? 0));

    const syncRes = await fetchJson(`${stack.baseUrl}/api/sync?since=${syncCursorBefore}`);
    assert.equal(syncRes.status, 200);
    const latestByIssue = new Map<string, Record<string, unknown>>();
    for (const a of ((syncRes.body.actions as Array<Record<string, unknown>>) ?? []).filter((x) => x.entityType === 'issue')) {
      if (a.payload && typeof a.payload === 'object') latestByIssue.set(String(a.entityId), a.payload as Record<string, unknown>);
    }
    assert.equal(latestByIssue.get('I3751')?.latestUnreadSeq, 0);
    assert.ok(Number(latestByIssue.get('I3751')?.lastReadSeq ?? 0) >= reply1.inboxSeq);
    assert.equal(latestByIssue.get('I3752')?.manualUnread, false);
    assert.equal(latestByIssue.get('I3752')?.latestUnreadSeq, 0);
    assert.equal(latestByIssue.get('I3753')?.ownerSignal, 'needs_decision');

    for (const [id, expectedSeq] of [['I3751', reply1.inboxSeq], ['I3752', reply2.inboxSeq], ['I3753', 0]] as const) {
      const det = await fetchJson(`${stack.baseUrl}/api/issues/${id}`);
      assert.equal(det.status, 200);
      assert.equal(det.body.manualUnread, false);
      assert.equal(det.body.latestUnreadSeq, 0);
      assert.ok(Number(det.body.lastReadSeq ?? 0) >= expectedSeq);
      assert.ok(Number(det.body.lastReadAt ?? 0) > 0);
      if (id === 'I3753') assert.equal(det.body.ownerSignal, 'needs_decision');
    }

    const markAgain = await postJson(`${stack.baseUrl}/api/issues/I3751/unread`, {});
    assert.equal(markAgain.status, 200);
    assert.equal(markAgain.body.manualUnread, true);
    assert.ok(Number(markAgain.body.lastReadSeq) >= reply1.inboxSeq);
    const bootUnread = await fetchJson(`${stack.baseUrl}/api/bootstrap`);
    const b1Unread = ((bootUnread.body.openIssues as Array<Record<string, unknown>>) ?? []).find((x) => x.id === 'I3751')!;
    assert.equal(b1Unread.manualUnread, true);
  });

  it('GET /api/issues/:id deduplicates meta.replies with inbox: prefix against live inbox replies', async () => {
    await kernelClient.request({
      op: 'issue.create',
      issue: { id: 'I3754', num: 3754, title: 'Meta reply dedup', createdBy: 'user', assigneeId: 'agent1' },
    });
    const posted = await kernelClient.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I3754', ownerSignal: 'notify', payload: { issueId: 'I3754', text: 'Only once please' } },
    });
    await kernelClient.request({
      op: 'issue.update',
      issue: {
        id: 'I3754',
        meta: { replies: [{ id: `inbox:${posted.inboxSeq}`, ref: `inbox:${posted.inboxSeq}`, text: 'Only once please', from: 'agent1', at: Date.now() }] },
      },
    });

    const det = await fetchJson(`${stack.baseUrl}/api/issues/I3754`);
    assert.equal(det.status, 200);
    const replies = (det.body.replies as Array<Record<string, unknown>>) ?? [];
    assert.equal(replies.length, 1, `Expected 1 deduplicated reply, got ${replies.length}`);
  });

  it('Owner ordinary reply auto-resolves delivered owner_requests, drops Pending->Recent, preserves future schedules, and respects explicit resolveRequests', async () => {
    await kernelClient.request({
      op: 'issue.create',
      issue: { id: 'I3755', num: 3755, title: 'Condition A auto-resolve E2E', createdBy: 'agent1', assigneeId: 'agent1' },
    });

    const q1 = await kernelClient.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I3755', needsReply: true, payload: { issueId: 'I3755', text: 'Q1: Approve schema cutover?' } },
    });

    const q2Future = await kernelClient.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I3755', needsReply: true, deliverAt: Date.now() + 60_000, payload: { issueId: 'I3755', text: 'Q2: Future follow-up check' } },
    });

    let rail = queryOwnerLeftRail(stack.db.raw);
    assert.equal(rail.pending.filter((it) => it.id === 'I3755').length, 1);
    assert.equal(rail.pending.find((it) => it.id === 'I3755')?.openRequestCount, 1);
    assert.equal(rail.pending.find((it) => it.id === 'I3755')?.openRequests[0]?.requestRef, 'Q1');

    const ownerSay = await postJson(`${stack.baseUrl}/api/issues/I3755/say`, { text: 'Confirmed, go ahead', seenSeq: q1.inboxSeq });
    assert.equal(ownerSay.status, 200);
    const ownerReplySeq = Number((ownerSay.body.input as Record<string, unknown>)?.seq ?? 0);
    assert.ok(ownerReplySeq > q1.inboxSeq);

    const q1Row = stack.db.raw
      .prepare(`SELECT resolved_at, resolved_reason, resolved_by, resolved_source_seq FROM owner_requests WHERE inbox_seq = ?`)
      .get(q1.inboxSeq) as { resolved_at: number | null; resolved_reason: string | null; resolved_by: string | null; resolved_source_seq: number | null };
    assert.ok(q1Row.resolved_at && q1Row.resolved_at > 0);
    assert.equal(q1Row.resolved_reason, 'answered');
    assert.equal(q1Row.resolved_by, 'user');
    assert.equal(q1Row.resolved_source_seq, ownerReplySeq);

    const q2Row = stack.db.raw.prepare(`SELECT resolved_at, resolved_reason FROM owner_requests WHERE inbox_seq = ?`).get(q2Future.inboxSeq) as { resolved_at: number | null; resolved_reason: string | null };
    assert.equal(q2Row.resolved_at, null, 'Future-scheduled request MUST NOT be auto-resolved prematurely');
    assert.equal(q2Row.resolved_reason, null);

    const issueRow = stack.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get('I3755') as { owner_signal: string };
    assert.equal(issueRow.owner_signal, 'quiet');

    rail = queryOwnerLeftRail(stack.db.raw);
    assert.equal(rail.pending.filter((it) => it.id === 'I3755').length, 0);
    assert.equal(rail.recent.filter((it) => it.id === 'I3755').length, 1);

    const autoSyncRow = stack.db.raw
      .prepare(
        `SELECT payload FROM sync_actions
         WHERE entity_type = 'issue' AND entity_id = 'I3755'
           AND json_extract(payload, '$.op') = 'owner_requests_resolved'
         ORDER BY seq DESC LIMIT 1`,
      )
      .get() as { payload: string } | undefined;
    assert.ok(autoSyncRow, 'owner_requests_resolved sync_action must be emitted');
    const autoSyncPayload = JSON.parse(autoSyncRow.payload) as { auto?: boolean; sourceSeq?: number };
    assert.equal(autoSyncPayload.auto, true);
    assert.equal(autoSyncPayload.sourceSeq, ownerReplySeq);

    const q3 = await kernelClient.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I3755', needsReply: true, payload: { issueId: 'I3755', text: 'Q3: Enable canary flag?' } },
    });
    const q4 = await kernelClient.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I3755', needsReply: true, payload: { issueId: 'I3755', text: 'Q4: Roll out to region B?' } },
    });
    rail = queryOwnerLeftRail(stack.db.raw);
    const pendingAgain = rail.pending.find((it) => it.id === 'I3755');
    assert.ok(pendingAgain, 'New AI needs_reply must return issue to Pending');
    assert.equal(pendingAgain.openRequestCount, 2);

    const explicitReply = await postJson(`${stack.baseUrl}/api/issues/I3755/say`, {
      text: 'Yes to canary flag only',
      seenSeq: q4.inboxSeq,
      resolveRequests: [{ issueId: 'I3755', requestRef: 'Q3', reason: 'answered' }],
    });
    assert.equal(explicitReply.status, 200);
    const q3After = stack.db.raw.prepare(`SELECT resolved_reason FROM owner_requests WHERE inbox_seq = ?`).get(q3.inboxSeq) as { resolved_reason: string | null };
    const q4After = stack.db.raw.prepare(`SELECT resolved_reason FROM owner_requests WHERE inbox_seq = ?`).get(q4.inboxSeq) as { resolved_reason: string | null };
    assert.equal(q3After.resolved_reason, 'answered');
    assert.equal(q4After.resolved_reason, null, 'Explicit resolveRequests must leave unbound Q4 open');
    const sigPartial = stack.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get('I3755') as { owner_signal: string };
    assert.equal(sigPartial.owner_signal, 'needs_decision');

    await kernelClient.request({
      op: 'inbox.post',
      message: { targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: 'I3755', payload: { issueId: 'I3755', text: 'CC copy', cc: true, routedTo: 'worker-1' } },
    });
    const q4AfterCc = stack.db.raw.prepare(`SELECT resolved_reason FROM owner_requests WHERE inbox_seq = ?`).get(q4.inboxSeq) as { resolved_reason: string | null };
    assert.equal(q4AfterCc.resolved_reason, null, 'CC copy must NEVER trigger Condition A auto-resolve');
  });

  it('replays the original HTTP reply and CC across reassignment and worker exit', async () => {
    const say = async (id: string, clientMutationId: string, seenSeq: number) => {
      const result = await postJson(`${stack.baseUrl}/api/issues/${id}/say`, { text: 'ok', clientMutationId, seenSeq });
      assert.equal(result.status, 200);
      return result.body.input;
    };
    const open = (id: string) =>
      stack.db.raw.prepare('SELECT inbox_seq, request_num FROM owner_requests WHERE issue_id=? AND resolved_at IS NULL').get(id)!;
    for (const num of [3954, 3955]) {
      const id = 'I' + num;
      await kernelClient.request({ op: 'issue.create', issue: { id, num, title: 'decision', assigneeId: 'agent1', needsReply: true } });
      const seq = Number(open(id).inbox_seq);
      const reply = await say(id, 'one', seq);
      assert.equal(open(id), undefined);
      await kernelClient.request({ op: 'issue.update', issue: { id, assigneeId: 'worker-1', needsReply: true } });
      assert.deepEqual(await say(id, 'one', seq), reply);
      assert.equal(open(id).request_num, 2);
      assert.equal(stack.db.raw.prepare("SELECT count(*) n FROM inbox WHERE sender_id='user' AND ref_id=?").get(id)?.n, 1);
    }
    const seq = Number(open('I3954').inbox_seq);
    const reply = await say('I3954', 'two', seq);
    assert.equal(open('I3954'), undefined);
    stack.db.raw.exec("UPDATE actors SET status='exited' WHERE id='worker-1'");
    await kernelClient.request({ op: 'issue.update', issue: { id: 'I3954', needsReply: true } });
    assert.deepEqual(await say('I3954', 'two', seq), reply);
    assert.equal(open('I3954').request_num, 3);
    assert.equal(stack.db.raw.prepare("SELECT count(*) n FROM inbox WHERE sender_id='user' AND ref_id='I3954'").get()?.n, 3);
  });
});

describe('Batch 2 Gateway: Actor issue_id exposure + Issue History Denoising', () => {
  let tmpDir: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gateway: GatewayServer;
  let baseUrl: string;
  let socketPath: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-batch2-gw-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');

    kernelDb = openKernelDb(dbPath);
    const now = Date.now();
    kernelDb.inTransaction(() => {
      kernelDb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
        )
        .run(now);
    });

    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernelServer.start();

    gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      ssePollMs: 15,
      sseHeartbeatMs: 5000,
      requireAuth: false,
      authPassphrase: '',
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

  it('exposes issue_id/issueId on /api/bootstrap, /api/agents, and /api/sync across idle -> running -> idle transitions', async () => {
    const kc = new KernelClient(socketPath);
    await kc.connect();
    try {
      const seqBefore = kernelDb.getLatestSyncSeq();
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-linked-1',
          kind: 'worker',
          name: 'worker-console',
          parentId: 'root',
          status: 'idle',
          issueId: 'I3514',
        },
      });

      // /api/bootstrap
      const boot = await fetchJson(`${baseUrl}/api/bootstrap`);
      assert.equal(boot.status, 200);
      const bootActors = boot.body.actors as Array<Record<string, unknown>>;
      const linkedBoot = bootActors.find((a) => a.id === 'w-linked-1');
      assert.ok(linkedBoot, 'expected w-linked-1 in /api/bootstrap');
      assert.equal(Object.hasOwn(linkedBoot, 'issue_id'), false, '/api/bootstrap actor must not duplicate legacy issue_id');
      assert.equal(linkedBoot.issueId, 'I3514');

      // /api/agents
      const agentsRes = await fetchJson(`${baseUrl}/api/agents`);
      assert.equal(agentsRes.status, 200);
      const listed = (agentsRes.body.agents as Array<Record<string, unknown>>).find((a) => a.id === 'w-linked-1');
      assert.ok(listed);
      assert.equal(listed.issue_id, 'I3514');
      assert.equal(listed.issueId, 'I3514');

      // /api/sync delivers initial actor upsert with issueId & issue_id
      const syncRes = await fetchJson(`${baseUrl}/api/sync?since=${seqBefore}`);
      assert.equal(syncRes.status, 200);
      const syncActions = syncRes.body.actions as Array<Record<string, unknown>>;
      const actorAction = syncActions.find((a) => a.entityType === 'actor' && a.entityId === 'w-linked-1');
      assert.ok(actorAction, 'expected actor sync action');
      const payload = actorAction.payload as Record<string, unknown>;
      assert.equal(payload.issueId, 'I3514');
      assert.equal(Object.hasOwn(payload, 'issue_id'), false, '/api/sync actor payload must not duplicate legacy issue_id');

      // Transition idle -> running -> idle via status-only updates ({ id, status } in sync_actions)
      const seqBeforeTransitions = Number(syncRes.body.seq);
      await kc.request({ op: 'actor.patch', actorId: 'w-linked-1', patch: { status: 'running' } });
      await kc.request({ op: 'actor.patch', actorId: 'w-linked-1', patch: { status: 'idle' } });

      // Confirm raw sync_actions rows for the two status-only patches did NOT include issueId
      const rawStatusRows = kernelDb.raw
        .prepare(`SELECT payload FROM sync_actions WHERE entity_type = 'actor' AND entity_id = 'w-linked-1' AND seq > ? ORDER BY seq ASC`)
        .all(seqBeforeTransitions) as Array<{ payload: string }>;
      assert.equal(rawStatusRows.length, 2);
      assert.equal('issueId' in JSON.parse(rawStatusRows[0].payload), false);
      assert.equal('issueId' in JSON.parse(rawStatusRows[1].payload), false);

      // Gateway /api/sync MUST hydrate full actor row so issueId survives status-only { id, status } transitions
      const syncTransRes = await fetchJson(`${baseUrl}/api/sync?since=${seqBeforeTransitions}`);
      assert.equal(syncTransRes.status, 200);
      const transActions = (syncTransRes.body.actions as Array<Record<string, unknown>>).filter(
        (a) => a.entityType === 'actor' && a.entityId === 'w-linked-1',
      );
      assert.equal(transActions.length, 2);
      for (const act of transActions) {
        const p = act.payload as Record<string, unknown>;
        assert.equal(p.issueId, 'I3514', 'issueId must survive status-only actor sync updates');
        assert.equal(Object.hasOwn(p, 'issue_id'), false, 'actor sync payload must not duplicate legacy issue_id');
      }
    } finally {
      await kc.close();
    }
  });

  it('filters event touchOnly & 65+ legacy no-op upsert rows BEFORE LIMIT 50 without evicting real history or fabricating created', async () => {
    const kc = new KernelClient(socketPath);
    await kc.connect();
    try {
      // Both comment-only cases need live assignees. A missing one would record a real reassignment.
      for (const id of ['worker-a', 'worker-b']) {
        await kc.request({ op: 'actor.upsert', actor: { id, kind: 'worker', name: id, parentId: 'root', status: 'idle' } });
      }
      // 1. Create issue, then perform real status change + assignee change
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I3514', num: 3514, title: 'Denoise history', status: 'todo', assigneeId: 'root' },
      });
      await kc.request({ op: 'issue.update', issue: { id: 'I3514', status: 'doing' } });
      await kc.request({ op: 'issue.update', issue: { id: 'I3514', assigneeId: 'worker-a' } });

      // 2. Post issue_say comments (emits op='event', touchOnly: true)
      const seqBeforeSay = kernelDb.getLatestSyncSeq();
      for (let i = 1; i <= 5; i += 1) {
        await kc.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'root',
            senderId: 'user',
            kind: 'issue_say',
            refId: 'I3514',
            payload: { text: `Comment #${i}` },
          },
        });
      }

      // Verify /api/sync STILL delivers refreshed issue summary for op='event' touchOnly
      const syncAfterSay = await fetchJson(`${baseUrl}/api/sync?since=${seqBeforeSay}`);
      assert.equal(syncAfterSay.status, 200);
      const issueSyncActions = (syncAfterSay.body.actions as Array<Record<string, unknown>>).filter(
        (a) => a.entityType === 'issue' && a.entityId === 'I3514',
      );
      assert.ok(issueSyncActions.length >= 1, 'touchOnly event actions must still refresh issue summary in /api/sync');
      assert.equal(issueSyncActions[0].op, 'upsert');

      // 3. Inject 65 legacy pre-Batch-2 no-op { id, updatedAt } upsert rows AFTER real history (> LIMIT 50!)
      const tBase = Date.now() + 1000;
      for (let i = 0; i < 65; i += 1) {
        const payload =
          i % 3 === 0
            ? { id: 'I3514', updatedAt: tBase + i }
            : i % 3 === 1
              ? { id: 'I3514', updated_at: tBase + i, by: 'root' }
              : { id: 'I3514', updatedAt: tBase + i, touchOnly: true };
        kernelDb.appendSyncAction('issue', 'I3514', 'upsert', payload, tBase + i);
      }

      // 4. Add approval + close with result/reason + reopen
      kernelDb.appendSyncAction(
        'issue',
        'I3514',
        'upsert',
        { id: 'I3514', decision: 'approved', approved: true, approval: 'approved', by: 'user' },
        tBase + 200,
      );
      kernelDb.appendSyncAction(
        'issue',
        'I3514',
        'upsert',
        { id: 'I3514', status: 'done', result: 'shipped cleanly', reason: 'completed', by: 'root' },
        tBase + 210,
      );
      kernelDb.appendSyncAction(
        'issue',
        'I3514',
        'upsert',
        { id: 'I3514', status: 'todo', reason: 'follow-up needed', by: 'user' },
        tBase + 220,
      );

      const detailRes = await fetchJson(`${baseUrl}/api/issues/I3514`);
      assert.equal(detailRes.status, 200);
      const history = detailRes.body.history as Array<Record<string, unknown>>;

      // All 6 real events MUST survive 65 legacy spam rows + 5 event rows (LIMIT 50 did NOT evict created/doing/assignee!)
      assert.equal(history.length, 6, `Expected 6 denoised history events, got ${history.length}: ${JSON.stringify(history)}`);
      assert.equal(history[0].type, 'created');
      assert.equal(history[1].stage, 'doing');
      assert.equal(history[2].assignee, 'worker-a');
      assert.equal(history[3].approved, true);
      assert.equal(history[3].approval, 'approved');
      assert.equal(history[4].type, 'closed');
      assert.equal(history[4].result, 'shipped cleanly');
      assert.equal(history[4].reason, 'completed');
      assert.equal(history[5].reason, 'follow-up needed');
      assert.equal(history[5].why, 'follow-up needed');

      // 5. Issue with ONLY spam rows must fall back to synthetic created (issue.created_at), NOT fabricate created from spam ts
      const origCreatedAt = 1_700_000_000_000;
      const spamTs = origCreatedAt + 999_999;
      kernelDb.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES ('I598', 598, 'Only spam rows', '', 'todo', 2, 'root', NULL, ?, ?, '{}')`,
        )
        .run(origCreatedAt, spamTs);
      kernelDb.appendSyncAction('issue', 'I598', 'upsert', { id: 'I598', updatedAt: spamTs }, spamTs);
      kernelDb.appendSyncAction('issue', 'I598', 'event', { id: 'I598', updatedAt: spamTs + 1, touchOnly: true }, spamTs + 1);

      const spamOnlyRes = await fetchJson(`${baseUrl}/api/issues/I598`);
      assert.equal(spamOnlyRes.status, 200);
      const spamOnlyHist = spamOnlyRes.body.history as Array<Record<string, unknown>>;
      assert.equal(spamOnlyHist.length, 1);
      assert.equal(spamOnlyHist[0].type, 'created');
      assert.equal(spamOnlyHist[0].at, origCreatedAt, 'must use synthetic issue.created_at, not spam row ts');

      // 6. Verify meta.history preserves body/approval/deferUntil/startsApprovalRound=true while dropping identical no-op & startsApprovalRound=false spam
      const now = Date.now();
      kernelDb.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES ('I599', 599, 'Legacy meta history noise', '', 'doing', 2, 'worker-b', NULL, ?, ?, ?)`,
        )
        .run(
          now - 10_000,
          now - 500,
          JSON.stringify({
            history: [
              { type: 'created', at: now - 10_000, by: 'root', stage: 'todo', assignee: 'root', title: 'Legacy meta history noise', body: 'v1' },
              { type: 'updated', at: now - 9_000, by: 'root', stage: 'todo', assignee: 'root', title: 'Legacy meta history noise', body: 'v1', startsApprovalRound: false },
              { type: 'updated', at: now - 8_000, by: 'root', stage: 'todo', assignee: 'root', title: 'Legacy meta history noise', body: 'v2 spec updated' },
              { type: 'updated', at: now - 7_500, by: 'root', stage: 'todo', assignee: 'root', title: 'Legacy meta history noise', body: 'v2 spec updated' },
              { type: 'updated', at: now - 7_000, by: 'root', stage: 'doing', assignee: 'root', title: 'Legacy meta history noise', body: 'v2 spec updated' },
              { type: 'updated', at: now - 6_000, by: 'root', stage: 'doing', assignee: 'root', title: 'Legacy meta history noise', body: 'v2 spec updated', approval: 'pending', startsApprovalRound: true },
              { type: 'updated', at: now - 5_000, by: 'root', stage: 'doing', assignee: 'root', title: 'Legacy meta history noise', body: 'v2 spec updated', approval: 'pending', deferUntil: now + 86_400_000 },
              { type: 'updated', at: now - 4_500, by: 'root', stage: 'doing', assignee: 'root', title: 'Legacy meta history noise', body: 'v2 spec updated', approval: 'pending', deferUntil: now + 86_400_000 },
              { type: 'updated', at: now - 3_000, by: 'root', stage: 'doing', assignee: 'worker-b', title: 'Legacy meta history noise', body: 'v2 spec updated', approval: 'pending', deferUntil: now + 86_400_000 },
              { type: 'updated', at: now - 2_000, by: 'user', stage: 'doing', assignee: 'worker-b', reason: 'approved rollout' },
              { type: 'closed', at: now - 1_000, by: 'root', stage: 'done' },
              { type: 'reopened', at: now - 500, by: 'user', stage: 'todo' },
            ],
          }),
        );
      // Also post an issue_say after migration timestamp (must be filtered out as op='event' touchOnly)
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I599',
          payload: { text: 'New comment after migration' },
        },
      });

      const metaDetailRes = await fetchJson(`${baseUrl}/api/issues/I599`);
      assert.equal(metaDetailRes.status, 200);
      const metaHist = metaDetailRes.body.history as Array<Record<string, unknown>>;
      // Kept: created, body->v2, stage->doing, approval='pending'+startsApprovalRound=true, deferUntil, assignee->worker-b, reason='approved rollout', closed, reopened (9 real events; 3 no-ops + 1 event touch dropped)
      assert.equal(metaHist.length, 9, `Expected 9 denoised meta.history events, got ${metaHist.length}: ${JSON.stringify(metaHist)}`);
      assert.equal(metaHist[0].type, 'created');
      assert.equal(metaHist[1].body, 'v2 spec updated');
      assert.equal(metaHist[2].stage, 'doing');
      assert.equal(metaHist[3].approval, 'pending');
      assert.equal(metaHist[3].startsApprovalRound, true);
      assert.equal(typeof metaHist[4].deferUntil, 'number');
      assert.equal(metaHist[5].assignee, 'worker-b');
      assert.equal(metaHist[6].reason, 'approved rollout');
      assert.equal(metaHist[7].type, 'closed');
      assert.equal(metaHist[8].type, 'reopened');
    } finally {
      await kc.close();
    }
  });
});

describe('Wave 8 A3: Issue bidirectional wakeups (Owner say/approve/reject on Owner-visible)', () => {
  let tmpDir: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gateway: GatewayServer;
  let baseUrl: string;
  let wakeups: WakeupEvent[];

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wave8-a3-gw-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');

    kernelDb = openKernelDb(dbPath);
    const now = Date.now();
    kernelDb.inTransaction(() => {
      const ins = kernelDb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      ins.run('root', 'root', 'root', null, null, 'idle', 'gemini-4-neon', '.', -1, 0, now);
      ins.run('proj-alpha', 'worker', 'alpha', 'root', 'proj-alpha', 'idle', 'gemini-4-neon', '.', 10000, 0, now);
      ins.run('worker-filer', 'worker', 'filer', 'proj-alpha', 'proj-alpha', 'idle', 'gemini-4-neon', '.', 5000, 0, now);
    });

    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    wakeups = [];
    kernelServer.scheduler.onWakeup((ev) => wakeups.push(ev));
    await kernelServer.start();

    gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      ssePollMs: 15,
      sseHeartbeatMs: 5000,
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

  it('POST /api/issues/:id/say on Owner-visible routes primary now wakeup to returnTarget and silent next CC to root, NEVER to user', async () => {
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I-user-say-1',
        num: 101,
        title: 'Need owner decision on deploy window',
        project_id: 'proj-alpha',
        assignee_id: 'proj-alpha',
        meta: { created_by: 'worker-filer' },
      }),
    });
    assert.equal(created.status, 201);

    const sayRes = await fetchJson(`${baseUrl}/api/issues/I-user-say-1/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Proceed at 22:00 UTC',
        replyTo: 'msg-orig-9',
      }),
    });
    assert.equal(sayRes.status, 200);
    assert.equal(sayRes.body.ok, true);
    const input = sayRes.body.input as { targetActorIds: string[]; targetActorId: string; ccActorIds?: string[] };
    // Worker filer on Owner-visible issue is never woken; routes primary to live project coordinator + silent root CC
    assert.deepEqual(input.targetActorIds, ['proj-alpha']);
    assert.deepEqual(input.ccActorIds, ['root']);

    // Verify SQLite inbox rows: proj-alpha gets read=now, root gets silent CC (read=next, cc=true); worker-filer & user get NOTHING
    const rows = kernelDb.raw
      .prepare(
        `SELECT target_actor_id, sender_id, kind, ref_id, read_urgency, payload
         FROM inbox WHERE ref_id = 'I-user-say-1' ORDER BY target_actor_id ASC`,
      )
      .all() as Array<{
      target_actor_id: string;
      sender_id: string;
      kind: string;
      ref_id: string;
      read_urgency: string;
      payload: string;
    }>;
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((r) => r.target_actor_id),
      ['proj-alpha', 'root'],
    );
    const rootRow = rows.find((r) => r.target_actor_id === 'root')!;
    const projRow = rows.find((r) => r.target_actor_id === 'proj-alpha')!;
    assert.equal(projRow.sender_id, 'user');
    assert.equal(projRow.kind, 'issue_say');
    assert.equal(projRow.read_urgency, 'now');
    assert.equal((JSON.parse(projRow.payload) as { text: string; replyTo: string }).text, 'Proceed at 22:00 UTC');
    assert.equal((JSON.parse(projRow.payload) as { replyTo: string }).replyTo, 'msg-orig-9');
    assert.equal(rootRow.read_urgency, 'next');
    assert.equal((JSON.parse(rootRow.payload) as { cc?: boolean }).cc, true);

    const userInbox = kernelDb.raw
      .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'user'`)
      .get() as { c: number };
    assert.equal(userInbox.c, 0, 'Owner reply must NEVER route back into user inbox');

    // Verify real scheduler wakeup fired for proj-alpha only (never worker-filer or user)
    assert.ok(wakeups.some((w) => w.actorId === 'proj-alpha'));
    assert.ok(!wakeups.some((w) => w.actorId === 'worker-filer'));
    assert.ok(!wakeups.some((w) => w.actorId === 'user'));

    // Project self-filed user issue: proj-alpha woken with now + root gets silent next CC
    const created2 = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I-user-say-dedup',
        num: 102,
        title: 'Project self-filed user issue',
        project_id: 'proj-alpha',
        assignee_id: 'proj-alpha',
        meta: { filer: 'proj-alpha' },
      }),
    });
    assert.equal(created2.status, 201);

    const sayRes2 = await fetchJson(`${baseUrl}/api/issues/I-user-say-dedup/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Acknowledged' }),
    });
    assert.equal(sayRes2.status, 200);
    const dedupRows = kernelDb.raw
      .prepare(`SELECT target_actor_id, read_urgency FROM inbox WHERE ref_id = 'I-user-say-dedup' ORDER BY target_actor_id ASC`)
      .all() as Array<{ target_actor_id: string; read_urgency: string }>;
    assert.deepEqual(
      dedupRows.map((r) => [r.target_actor_id, r.read_urgency]),
      [
        ['proj-alpha', 'now'],
        ['root', 'next'],
      ],
    );

    // Explicit body.to on Owner-visible still silently CCs root (read=next)
    const sayRes3 = await fetchJson(`${baseUrl}/api/issues/I-user-say-dedup/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: 'proj-alpha', text: 'Explicit target reply' }),
    });
    assert.equal(sayRes3.status, 200);
    const input3 = sayRes3.body.input as { targetActorIds: string[]; ccActorIds?: string[] };
    assert.deepEqual(input3.targetActorIds, ['proj-alpha']);
    assert.deepEqual(input3.ccActorIds, ['root']);
  });

  it('POST /api/issues/:id/approve and /reject are retired (404) while /say handles conversational replies', async () => {
    const c1 = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I-approve-1',
        num: 201,
        title: 'Production cutover discussion',
        project_id: 'proj-alpha',
        assignee_id: 'proj-alpha',
        meta: { created_by: 'worker-filer' },
      }),
    });
    assert.equal(c1.status, 201);

    const approveRes = await fetchJson(`${baseUrl}/api/issues/I-approve-1/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Approved for tonight' }),
    });
    assert.equal(approveRes.status, 404);

    const rejectRes = await fetchJson(`${baseUrl}/api/issues/I-approve-1/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Add rollback test first' }),
    });
    assert.equal(rejectRes.status, 404);

    // Owner uses /say -> routes primary to project coordinator (proj-alpha, read=now) + silent root CC (read=next), never waking worker-filer
    wakeups.length = 0;
    const sayRes = await fetchJson(`${baseUrl}/api/issues/I-approve-1/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Go ahead tonight' }),
    });
    assert.equal(sayRes.status, 200);
    assert.ok(wakeups.some((w) => w.actorId === 'proj-alpha'));
    assert.ok(!wakeups.some((w) => w.actorId === 'worker-filer'));
    assert.ok(!wakeups.some((w) => w.actorId === 'user'));
  });

  it('R97 #1: GET /api/issues/:id supports beforeSeq/limit cursor pagination to recover reply #1 on 115-reply issues', async () => {
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I-long-r97',
        num: 297,
        title: 'Long issue pagination regression',
        assignee_id: 'root',
      }),
    });
    assert.equal(created.status, 201);

    const now = Date.now() - 10_000;
    const insertInbox = kernelDb.raw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'now', 0, ?)`,
    );
    const totalReplies = 115;
    for (let i = 1; i <= totalReplies; i += 1) {
      const isUser = i % 2 === 1;
      const text = i === 1 ? 'EARLY_DECISION_ANCHOR_999' : `Long issue reply #${i}`;
      insertInbox.run(
        isUser ? 'root' : 'user',
        isUser ? 'user' : 'root',
        isUser ? 'issue_say' : 'report',
        'I-long-r97',
        JSON.stringify({ text }),
        now + i * 10,
      );
    }

    // 1. Default GET /api/issues/:id returns latest 100 replies with hasMoreReplies=true & repliesTotal=115
    const page1 = await fetchJson(`${baseUrl}/api/issues/I-long-r97`);
    assert.equal(page1.status, 200);
    const p1Replies = page1.body.replies as Array<{ seq: number; text: string }>;
    assert.equal(p1Replies.length, 100);
    assert.equal(page1.body.repliesTotal, totalReplies);
    assert.equal(page1.body.hasMoreReplies, true);
    assert.equal(page1.body.repliesTruncated, true);
    assert.equal(p1Replies.some((r) => r.text === 'EARLY_DECISION_ANCHOR_999'), false);
    assert.equal(p1Replies[p1Replies.length - 1]?.text, `Long issue reply #${totalReplies}`);

    // 2. Paginate backward with beforeSeq -> recovers remaining 15 replies including reply #1
    const page2 = await fetchJson(`${baseUrl}/api/issues/I-long-r97?beforeSeq=${p1Replies[0]!.seq}&limit=100`);
    assert.equal(page2.status, 200);
    const p2Replies = page2.body.replies as Array<{ seq: number; text: string }>;
    assert.equal(p2Replies.length, 15);
    assert.equal(page2.body.repliesTotal, totalReplies);
    assert.equal(page2.body.hasMoreReplies, false);
    assert.equal(p2Replies[0]?.text, 'EARLY_DECISION_ANCHOR_999');
    assert.ok(p2Replies[p2Replies.length - 1]!.seq < p1Replies[0]!.seq);

    // 3. Multi-page pagination with limit=50 recovers all 115 unique replies in ascending order
    const collected: Array<{ seq: number; text: string }> = [];
    let cursor: number | undefined;
    let pages = 0;
    while (pages < 5) {
      pages += 1;
      const qs = cursor === undefined ? '?limit=50' : `?beforeSeq=${cursor}&limit=50`;
      const res = await fetchJson(`${baseUrl}/api/issues/I-long-r97${qs}`);
      assert.equal(res.status, 200);
      assert.equal(res.body.repliesTotal, totalReplies);
      const batch = res.body.replies as Array<{ seq: number; text: string }>;
      collected.unshift(...batch);
      if (!res.body.hasMoreReplies) break;
      cursor = batch[0]!.seq;
    }
    assert.equal(pages, 3);
    assert.equal(collected.length, totalReplies);
    assert.equal(collected[0]?.text, 'EARLY_DECISION_ANCHOR_999');
    assert.equal(collected[collected.length - 1]?.text, `Long issue reply #${totalReplies}`);
    for (let i = 1; i < collected.length; i += 1) {
      assert.ok(collected[i]!.seq > collected[i - 1]!.seq, 'paginated issue replies must stay strictly ascending');
    }
  });

  it('R97 #3: GET /api/feed?scope=main skips 220+ concurrent issue replies and returns early main-chat history in one page', async () => {
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I-feed-flood-r97',
        num: 298,
        title: 'Concurrent issue reply flood',
        assignee_id: 'root',
      }),
    });
    assert.equal(created.status, 201);

    const now = Date.now() - 10_000;
    const insertInbox = kernelDb.raw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'now', 0, ?)`,
    );
    // 2 early main-chat messages (ref_id IS NULL)
    insertInbox.run('root', 'user', 'user_message', null, JSON.stringify({ text: 'EARLY_MAIN_ANCHOR_1' }), now + 1);
    insertInbox.run('user', 'root', 'report', null, JSON.stringify({ text: 'EARLY_MAIN_ANCHOR_2' }), now + 2);

    // Flood 220 issue replies after the main-chat messages
    for (let i = 1; i <= 220; i += 1) {
      insertInbox.run(
        'user',
        'root',
        'report',
        'I-feed-flood-r97',
        JSON.stringify({ text: `Flood issue reply #${i}` }),
        now + 100 + i,
      );
    }

    // 1. Unscoped GET /api/feed?limit=40 is saturated by issue replies (0 main-chat items)
    const unscoped = await fetchJson(`${baseUrl}/api/feed?limit=40`);
    assert.equal(unscoped.status, 200);
    const unscopedFeed = unscoped.body.feed as Array<{ seq: number; text: string; about?: string }>;
    assert.equal(unscopedFeed.length, 40);
    assert.equal(unscopedFeed.filter((item) => !item.about).length, 0);

    // 2. Scoped GET /api/feed?before=<oldestUnscopedSeq>&limit=40&scope=main recovers both early main-chat messages in 1 call
    const oldestUnscopedSeq = unscopedFeed[0]!.seq;
    const mainBefore = await fetchJson(`${baseUrl}/api/feed?before=${oldestUnscopedSeq}&limit=40&scope=main`);
    assert.equal(mainBefore.status, 200);
    const mainItems = mainBefore.body.feed as Array<{ seq: number; text: string; about?: string }>;
    assert.deepEqual(
      mainItems.map((i) => i.text),
      ['EARLY_MAIN_ANCHOR_1', 'EARLY_MAIN_ANCHOR_2'],
    );
    assert.equal(mainItems.every((i) => !i.about), true);
    assert.equal(Boolean(mainBefore.body.more), false);

    // 3. Scoped recent GET /api/feed?limit=40&scope=main is isolated from unscoped cache and returns only main-chat items
    const mainRecent = await fetchJson(`${baseUrl}/api/feed?limit=40&scope=main`);
    assert.equal(mainRecent.status, 200);
    const mainRecentItems = mainRecent.body.feed as Array<{ seq: number; text: string; about?: string }>;
    assert.deepEqual(
      mainRecentItems.map((i) => i.text),
      ['EARLY_MAIN_ANCHOR_1', 'EARLY_MAIN_ANCHOR_2'],
    );
    assert.equal(mainRecentItems.every((i) => !i.about), true);
  });

  it('user close/reopen/update records by="user" and type="reopened", preserves assistant actors, and recovers legacy close events', async () => {
    // 1. User creates unassigned issue ("先记下来"), closes it, reopens it, then edits priority.
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I-5103-user',
        num: 5103,
        title: 'User manual close and reopen',
      }),
    });
    assert.equal(created.status, 201);

    const closed = await fetchJson(`${baseUrl}/api/issues/I-5103-user/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(closed.status, 200);

    const detailAfterClose = await fetchJson(`${baseUrl}/api/issues/I-5103-user`);
    assert.equal(detailAfterClose.status, 200);
    assert.equal(detailAfterClose.body.closedBy, 'user');
    assert.equal(detailAfterClose.body.updatedBy, 'user');
    const histAfterClose = detailAfterClose.body.history as Array<{ type: string; by: string; stage: string }>;
    assert.deepEqual(
      histAfterClose.map((ev) => ({ type: ev.type, by: ev.by, stage: ev.stage })),
      [
        { type: 'created', by: 'user', stage: 'todo' },
        { type: 'closed', by: 'user', stage: 'done' },
      ],
    );

    const reopened = await fetchJson(`${baseUrl}/api/issues/I-5103-user/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(reopened.status, 200);

    const patched = await fetchJson(`${baseUrl}/api/issues/I-5103-user`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ priority: 1 }),
    });
    assert.equal(patched.status, 200);

    const detailAfterReopen = await fetchJson(`${baseUrl}/api/issues/I-5103-user`);
    assert.equal(detailAfterReopen.status, 200);
    assert.equal(detailAfterReopen.body.updatedBy, 'user');
    const histAfterReopen = detailAfterReopen.body.history as Array<{ type: string; by: string; stage: string }>;
    assert.deepEqual(
      histAfterReopen.map((ev) => ({ type: ev.type, by: ev.by, stage: ev.stage })),
      [
        { type: 'created', by: 'user', stage: 'todo' },
        { type: 'closed', by: 'user', stage: 'done' },
        { type: 'reopened', by: 'user', stage: 'todo' },
        { type: 'updated', by: 'user', stage: 'todo' },
      ],
    );

    // 2. Assistant (root / worker) mutations still attribute to the assistant actor, never 'user'.
    const kernelClient = new KernelClient(path.join(tmpDir, 'kernel.sock'));
    await kernelClient.connect();
    try {
      await kernelClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-5103', name: 'Worker 5103', kind: 'worker', parentId: 'root', status: 'running' },
      });
      const aiCreated = await kernelClient.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'worker-5103',
        issue: { id: 'I-5103-ai', num: 5104, title: 'Assistant issue', assigneeId: 'worker-5103' },
      });
      assert.equal(aiCreated.id, 'I-5103-ai');
      await kernelClient.request({
        op: 'issue.update',
        callerActorId: 'worker-5103',
        issue: { id: 'I-5103-ai', status: 'doing' },
      });
      await kernelClient.request({
        op: 'issue.close',
        callerActorId: 'worker-5103',
        close: { issueId: 'I-5103-ai', status: 'done', summary: 'completed by worker' },
      });
      await kernelClient.request({
        op: 'issue.update',
        callerActorId: 'root',
        issue: { id: 'I-5103-ai', status: 'todo' },
      });
    } finally {
      await kernelClient.close();
    }
    const aiDetail = await fetchJson(`${baseUrl}/api/issues/I-5103-ai`);
    assert.equal(aiDetail.status, 200);
    const aiHist = aiDetail.body.history as Array<{ type: string; by: string; stage: string }>;
    assert.deepEqual(
      aiHist.map((ev) => ({ type: ev.type, by: ev.by, stage: ev.stage })),
      [
        { type: 'created', by: 'worker-5103', stage: 'todo' },
        { type: 'updated', by: 'worker-5103', stage: 'doing' },
        { type: 'closed', by: 'worker-5103', stage: 'done' },
        { type: 'reopened', by: 'root', stage: 'todo' },
      ],
    );

    // 3. Legacy pre-fix sync_actions rows (missing `by` and `action`) still recover user close actor
    //    from issue_close_events and classify post-close upsert as reopened.
    const now = Date.now() - 5_000;
    kernelDb.raw.prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_by, participants, defer_until, created_at, updated_at, meta, owner_signal, notify_at, owner_exposed_at)
       VALUES ('I-5103-legacy', 5105, 'Legacy history', '', 'todo', 2, NULL, NULL, 'user', '[]', NULL, ?, ?, '{}', 'quiet', 0, ?)`,
    ).run(now, now + 2000, now);
    const closeRow = kernelDb.raw.prepare(
      `INSERT INTO issue_close_events (issue_id, status, summary, closed_by, inbox_seq, created_at)
       VALUES ('I-5103-legacy', 'done', '', 'user', NULL, ?)`,
    ).run(now + 1000);
    const legacyCloseId = Number(closeRow.lastInsertRowid);
    kernelDb.raw.prepare(
      `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'issue', 'I-5103-legacy', 'upsert', ?)`,
    ).run(now, JSON.stringify({ id: 'I-5103-legacy', status: 'todo', createdBy: 'user' }));
    kernelDb.raw.prepare(
      `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'issue', 'I-5103-legacy', 'upsert', ?)`,
    ).run(now + 1000, JSON.stringify({ id: 'I-5103-legacy', status: 'done', closeEventId: legacyCloseId }));
    kernelDb.raw.prepare(
      `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'issue', 'I-5103-legacy', 'upsert', ?)`,
    ).run(now + 2000, JSON.stringify({ id: 'I-5103-legacy', status: 'todo' }));

    const legacyDetail = await fetchJson(`${baseUrl}/api/issues/I-5103-legacy`);
    assert.equal(legacyDetail.status, 200);
    const legacyHist = legacyDetail.body.history as Array<{ type: string; by: string; stage: string }>;
    assert.deepEqual(
      legacyHist.map((ev) => ({ type: ev.type, by: ev.by, stage: ev.stage })),
      [
        { type: 'created', by: 'user', stage: 'todo' },
        { type: 'closed', by: 'user', stage: 'done' },
        { type: 'reopened', by: 'root', stage: 'todo' },
      ],
    );
  });
});
