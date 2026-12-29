import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fetchJson, postJson } from './helpers/http.ts';
import { type GatewayStackHandle, startGatewayStack } from './helpers/stack.ts';

describe('closed issue follow-up replies', () => {
  let stack: GatewayStackHandle;
  const ownerHeaders = { Authorization: 'Bearer owner-secret' };
  let issueDeliverable: string;

  beforeEach(async () => {
    stack = await startGatewayStack({
      prefix: 'leaf-i380-closed-reply-',
      createWorkDir: true,
      seed: (db, paths) => {
        const now = Date.now();
        issueDeliverable = path.join(paths.workDir, 'i380-report.html');
        fs.writeFileSync(issueDeliverable, '<!doctype html><html><body>I380</body></html>\n');
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
             VALUES ('root', 'root', 'Master', 'idle', -1, 0, ?)`,
          )
          .run(now);
        db.raw
          .prepare(
            `INSERT INTO issues
             (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
             VALUES ('I380', 380, 'Closed page reply', ?, 'done', 2, 'root', ?, ?, ?)`,
          )
          .run(`Review [[${issueDeliverable}]]`, now, now, JSON.stringify({ closeReason: 'completed' }));
        db.raw
          .prepare(
            `INSERT INTO deliverables
             (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id,
              from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
             VALUES ('issue', 'I380', 0, ?, ?, 'html', 'link', 'body:I380',
                     'root', ?, 0, 'Closed page reply', ?, 0)`,
          )
          .run(issueDeliverable, path.basename(issueDeliverable), now, now);
      },
      gatewayOptions: { authPassphrase: 'owner-secret' },
    });
  });

  afterEach(async () => {
    await stack.cleanup();
  });

  it('reopens done and cancelled issues through the workbench reply route', async () => {
    for (const [index, status] of ['done', 'cancelled'].entries()) {
      stack.db.raw.prepare('UPDATE issues SET status = ? WHERE id = ?').run(status, 'I380');
      const reply = await postJson(
        `${stack.baseUrl}/api/issues/I380/say`,
        { text: `Workbench follow-up ${status}`, clientMutationId: `workbench-${index}` },
        ownerHeaders,
      );
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      const detail = await fetchJson(`${stack.baseUrl}/api/issues/I380`, { headers: ownerHeaders });
      assert.equal(detail.status, 200);
      assert.equal(detail.body.status, 'doing');
      const inbox = stack.db.raw
        .prepare("SELECT target_actor_id, kind, payload FROM inbox WHERE sender_id = 'user' ORDER BY seq DESC LIMIT 1")
        .get() as { target_actor_id: string; kind: string; payload: string };
      assert.equal(inbox.target_actor_id, 'root');
      assert.equal(inbox.kind, 'issue_say');
      assert.equal(JSON.parse(inbox.payload).text, `Workbench follow-up ${status}`);
    }
  });

  it('reopens done and cancelled issues through a standalone deliverable reply', async () => {
    const pageUrl = `${stack.baseUrl}/api/deliverables/${encodeURIComponent(issueDeliverable)}/1/page/reply`;
    for (const [index, status] of ['done', 'cancelled'].entries()) {
      stack.db.raw.prepare('UPDATE issues SET status = ? WHERE id = ?').run(status, 'I380');
      const reply = await postJson(
        pageUrl,
        { text: `Deliverable follow-up ${status}`, issueId: 'I380', clientMutationId: `page-${index}` },
        ownerHeaders,
      );
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      assert.equal(reply.body.issue, 'I380');
      const detail = await fetchJson(`${stack.baseUrl}/api/issues/I380`, { headers: ownerHeaders });
      assert.equal(detail.status, 200);
      assert.equal(detail.body.status, 'doing');
      const inbox = stack.db.raw
        .prepare("SELECT target_actor_id, kind, payload FROM inbox WHERE sender_id = 'user' ORDER BY seq DESC LIMIT 1")
        .get() as { target_actor_id: string; kind: string; payload: string };
      assert.equal(inbox.target_actor_id, 'root');
      assert.equal(inbox.kind, 'issue_say');
      assert.equal(JSON.parse(inbox.payload).text, `Deliverable follow-up ${status}`);
    }
  });

  it('resumes parked and unassigned issues before accepting a workbench follow-up', async () => {
    const cases = [
      { name: 'parked', status: 'doing', deferUntil: -1, assignee: 'root' },
      { name: 'unassigned todo', status: 'todo', deferUntil: null, assignee: null },
    ] as const;
    for (const [index, item] of cases.entries()) {
      stack.db.raw
        .prepare('UPDATE issues SET status = ?, defer_until = ?, assignee_id = ?, meta = ? WHERE id = ?')
        .run(item.status, item.deferUntil, item.assignee, JSON.stringify(item.name === 'parked' ? { stage: 'parked', snooze: true } : {}), 'I380');
      const reply = await postJson(
        `${stack.baseUrl}/api/issues/I380/say`,
        { text: `Workbench follow-up ${item.name}`, clientMutationId: `workbench-resume-${index}` },
        ownerHeaders,
      );
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      const row = stack.db.raw
        .prepare('SELECT status, defer_until, assignee_id FROM issues WHERE id = ?')
        .get('I380') as { status: string; defer_until: number | null; assignee_id: string | null };
      assert.equal(row.status, 'doing');
      assert.equal(row.defer_until, null);
      assert.equal(row.assignee_id, 'root');
      const inbox = stack.db.raw
        .prepare("SELECT target_actor_id, payload FROM inbox WHERE sender_id = 'user' ORDER BY seq DESC LIMIT 1")
        .get() as { target_actor_id: string; payload: string };
      assert.equal(inbox.target_actor_id, 'root');
      assert.equal(JSON.parse(inbox.payload).text, `Workbench follow-up ${item.name}`);
    }
  });

  it('resumes parked and unassigned issues before accepting a standalone deliverable follow-up', async () => {
    const pageUrl = `${stack.baseUrl}/api/deliverables/${encodeURIComponent(issueDeliverable)}/1/page/reply`;
    const cases = [
      { name: 'parked', status: 'doing', deferUntil: -1, assignee: 'root' },
      { name: 'unassigned todo', status: 'todo', deferUntil: null, assignee: null },
    ] as const;
    for (const [index, item] of cases.entries()) {
      stack.db.raw
        .prepare('UPDATE issues SET status = ?, defer_until = ?, assignee_id = ?, meta = ? WHERE id = ?')
        .run(item.status, item.deferUntil, item.assignee, JSON.stringify(item.name === 'parked' ? { stage: 'parked', snooze: true } : {}), 'I380');
      const reply = await postJson(
        pageUrl,
        { text: `Deliverable follow-up ${item.name}`, issueId: 'I380', clientMutationId: `page-resume-${index}` },
        ownerHeaders,
      );
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      const row = stack.db.raw
        .prepare('SELECT status, defer_until, assignee_id FROM issues WHERE id = ?')
        .get('I380') as { status: string; defer_until: number | null; assignee_id: string | null };
      assert.equal(row.status, 'doing');
      assert.equal(row.defer_until, null);
      assert.equal(row.assignee_id, 'root');
      assert.equal(reply.body.to, 'root');
      const inbox = stack.db.raw
        .prepare("SELECT target_actor_id, payload FROM inbox WHERE sender_id = 'user' ORDER BY seq DESC LIMIT 1")
        .get() as { target_actor_id: string; payload: string };
      assert.equal(inbox.target_actor_id, 'root');
      assert.equal(JSON.parse(inbox.payload).text, `Deliverable follow-up ${item.name}`);
    }
  });
});

describe('atomic Owner issue replies', () => {
  let stack: GatewayStackHandle;
  let pageUrl: string;
  let wakeups: string[];
  const headers = { Authorization: 'Bearer owner-secret' };
  const parkedMeta = JSON.stringify({
    closeReason: 'completed', stage: 'parked', snooze: true, revisitAt: 123,
    result: 'keep this',
  });

  beforeEach(async () => {
    stack = await startGatewayStack({
      prefix: 'leaf-i5490-',
      createWorkDir: true,
      gatewayOptions: { authPassphrase: 'owner-secret' },
      seed(db, paths) {
        const file = path.join(paths.workDir, 'shared.html');
        fs.writeFileSync(file, '<!doctype html><title>Shared report</title>');
        pageUrl = `/api/deliverables/${encodeURIComponent(file)}/1/page/reply`;
        db.raw.exec(`
          INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES
            ('agent1', 'root', 'Master', NULL, NULL, 'idle', 1),
            ('project', 'worker', 'Project', 'agent1', 'project', 'idle', 1),
            ('worker', 'worker', 'Worker', 'project', 'project', 'idle', 1),
            ('dead', 'worker', 'Dead', 'agent1', NULL, 'killed', 1);
        `);
        for (const n of [1, 2]) {
          db.raw.prepare(`INSERT INTO issues
            (id, num, title, body, status, assignee_id, created_by, defer_until, meta, created_at, updated_at, owner_exposed_at)
            VALUES (?, ?, 'Review', ?, 'done', 'worker', 'project', -1, ?, 1, 1, 1)`)
            .run(`I${n}`, n, `Review [[${file}]]`, parkedMeta);
          db.raw.prepare(`INSERT INTO deliverables
            (source_kind, source_id, file_n, file_path, file_name, file_format, file_role,
             message_id, from_actor, at, from_feed, human_exposed_at, removed_from_source)
            VALUES ('issue', ?, 0, ?, 'shared.html', 'html', 'link', ?, 'project', 1, 0, 1, 0)`)
            .run(`I${n}`, file, `body:I${n}`);
        }
      },
    });
    wakeups = [];
    stack.kernel.scheduler.onWakeup(ev => wakeups.push(ev.actorId));
  });

  afterEach(async () => { await stack.cleanup(); });

  type Entry = 'workbench' | 'page';
  function reply(entry: Entry, fields: Record<string, unknown>, issueId = 'I1') {
    return entry === 'workbench'
      ? postJson(`${stack.baseUrl}/api/issues/${issueId}/say`, { text: 'Continue', ...fields }, headers)
      : postJson(stack.baseUrl + pageUrl, { issueId, text: 'Continue', ...fields }, headers);
  }

  function issue() {
    return stack.db.raw.prepare("SELECT * FROM issues WHERE id = 'I1'").get()!;
  }

  function changeBeforeDelivery(expectedTarget: string, sql: string) {
    const bridge = stack.gateway.bridge;
    const postInbox = bridge.postInbox.bind(bridge);
    bridge.postInbox = message => {
      bridge.postInbox = postInbox;
      assert.equal(message.targetActorId, expectedTarget);
      stack.db.raw.exec(sql);
      return postInbox(message);
    };
  }

  async function expectTarget(entry: Entry, target: string, fields: Record<string, unknown> = {}, expectedWakeups = [target]) {
    wakeups.length = 0;
    const response = await reply(entry, fields);
    assert.equal(response.status, 200, response.raw);
    const { input, inboxSeq, to } = response.body;
    const receipt = input as { targetActorId: string; seq: number };
    assert.equal(entry === 'page' ? to : receipt.targetActorId, target);
    const seq = Number(entry === 'page' ? inboxSeq : receipt.seq);
    const row = stack.db.raw.prepare(`SELECT target_actor_id, read_urgency, payload FROM inbox
      WHERE seq = ? AND ref_id = 'I1' AND sender_id = 'user' AND kind = 'issue_say'`).get(seq)!;
    assert.equal(row.target_actor_id, target);
    assert.equal(row.read_urgency, 'now');
    assert.equal(Object.hasOwn(JSON.parse(String(row.payload)), 'issueReplyRoute'), false);
    assert.deepEqual(wakeups, expectedWakeups);
    return issue();
  }

  function snapshot() {
    return {
      issue: issue(),
      inbox: stack.db.raw.prepare('SELECT * FROM inbox ORDER BY seq').all(),
      requests: stack.db.raw.prepare('SELECT * FROM owner_requests ORDER BY inbox_seq').all(),
      reads: stack.db.raw.prepare('SELECT * FROM owner_issue_state ORDER BY issue_id').all(),
      sync: stack.db.getLatestSyncSeq(),
      wakeups: [...wakeups],
    };
  }

  async function expectRejected(entry: Entry, fields: Record<string, unknown>, status: number, code: string) {
    const before = snapshot();
    const response = await reply(entry, fields);
    assert.equal(response.status, status, response.raw);
    assert.equal(response.body.code, code, response.raw);
    assert.deepEqual(snapshot(), before);
  }

  it('conflicting reply options leave a closed issue intact', async () => {
    await expectRejected('workbench', { seenRequestSeqs: [], resolveRequests: [{ requestRef: 'Q1' }] }, 400, 'BAD_REQUEST');
  });

  it('an explicit terminal recipient cannot take ownership of a cancelled issue', async () => {
    stack.db.raw.exec(`
      UPDATE issues SET status = 'cancelled' WHERE id = 'I1';
      UPDATE actors SET status = 'exited' WHERE id = 'worker';
    `);
    for (const status of ['killed', 'closed', 'exited']) {
      stack.db.raw.prepare("UPDATE actors SET status = ? WHERE id = 'dead'").run(status);
      await expectRejected('workbench', { to: 'dead' }, 409, 'FAILED_PRECONDITION');
    }
    await expectRejected('workbench', { to: 'missing' }, 404, 'NOT_FOUND');
  });

  it('a request lookup failure after inbox insertion rolls back the reply', async () => {
    await expectRejected('workbench', { resolveRequestRefs: ['Q999'] }, 404, 'NOT_FOUND');
  });

  it('losing the inbox sync write rolls back the reply, assignment repair and reopen together', async () => {
    stack.db.raw.exec(`
      UPDATE actors SET status = 'killed' WHERE id = 'worker';
      CREATE TRIGGER fail_reply_sync BEFORE INSERT ON sync_actions WHEN NEW.entity_type = 'inbox'
      BEGIN SELECT RAISE(ABORT, 'simulated inbox sync failure'); END;
    `);
    const before = snapshot();
    await assert.rejects(stack.gateway.bridge.postInbox({
      targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: 'I1',
      payload: { text: 'Follow up' },
    }), /simulated inbox sync failure/);
    assert.deepEqual(snapshot(), before);
  });

  it('a page mutation already used on another issue leaves the intended issue closed', async () => {
    const fields = { clientMutationId: 'another-issue' };
    const first = await reply('page', fields, 'I2');
    assert.equal(first.status, 200, first.raw);
    await expectRejected('page', fields, 409, 'CONFLICT');
  });

  it('a late silent copy cannot reopen an issue completed after the primary delivery', async () => {
    const before = issue();
    await stack.gateway.bridge.postInbox({
      targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: 'I1', readUrgency: 'next',
      payload: { text: 'Continue', cc: true, routedTo: 'worker' },
    });
    assert.deepEqual(issue(), before);
    assert.deepEqual(wakeups, []);
  });

  it('an explicit delivery to a held worker preserves its assignment without waking it', async () => {
    stack.db.raw.exec("UPDATE actors SET status = 'held' WHERE id = 'worker'");
    const row = await expectTarget('workbench', 'worker', { to: 'worker' }, []);
    assert.equal(row.status, 'doing');
    assert.equal(row.assignee_id, 'worker');
  });

  it('an explicit recipient can disappear after delivery without breaking receipt recovery', async () => {
    stack.db.raw.exec("UPDATE issues SET status = 'todo', defer_until = NULL, meta = '{}' WHERE id = 'I1'");
    const fields = { to: 'worker', clientMutationId: 'explicit' };
    const original = await reply('workbench', fields);
    assert.equal(original.status, 200, original.raw);
    assert.equal(issue().status, 'doing');
    stack.db.raw.exec(`
      UPDATE issues SET status = 'done' WHERE id = 'I1';
      DELETE FROM actors WHERE id = 'worker';
    `);
    const before = snapshot();
    assert.deepEqual((await reply('workbench', fields)).body, original.body);
    assert.deepEqual(snapshot(), before);
  });

  it('repairing a lost assignment does not obsolete requests the Owner has not seen', async () => {
    stack.db.raw.exec("UPDATE issues SET status = 'doing', defer_until = NULL WHERE id = 'I1'");
    const ask = (text: string) => stack.gateway.bridge.postInbox({
      targetActorId: 'user', senderId: 'worker', kind: 'issue_say', refId: 'I1',
      needsReply: true, payload: { text },
    });
    const seen = await ask('First question');
    await ask('New question');
    stack.db.raw.exec("UPDATE actors SET status = 'killed' WHERE id = 'worker'");
    const row = await expectTarget('workbench', 'agent1', { seenRequestSeqs: [seen.inboxSeq] });
    assert.equal(row.assignee_id, 'agent1');
    assert.equal(row.owner_signal, 'needs_decision');
    const requests = stack.db.raw.prepare(`SELECT resolved_reason FROM owner_requests
      WHERE issue_id = 'I1' ORDER BY inbox_seq`).all();
    assert.deepEqual(requests.map(r => r.resolved_reason), ['answered', null]);
  });

  for (const entry of ['workbench', 'page'] as const) {
    it(`${entry} leaves assigned todo work intact on rejection and replay`, async () => {
      const fields = { clientMutationId: 'todo' };
      const first = await reply(entry, fields);
      assert.equal(first.status, 200, first.raw);
      stack.db.raw.exec("UPDATE issues SET status = 'todo', defer_until = NULL WHERE id = 'I1'");
      const before = snapshot();
      assert.deepEqual((await reply(entry, fields)).body, first.body);
      assert.deepEqual(snapshot(), before);
      await expectRejected(entry, { ...fields, text: 'different' }, 409, 'CONFLICT');
      const invalid = entry === 'workbench' ? { seenRequestSeqs: [], resolveRequestRefs: ['Q1'] } : { cut: 'no' };
      await expectRejected(entry, invalid, 400, 'BAD_REQUEST');
    });

    it(`${entry} starts an assigned todo and clears metadata-only parking`, async () => {
      stack.db.raw.exec("UPDATE issues SET status = 'todo', defer_until = NULL, meta = '{}' WHERE id = 'I1'");
      assert.equal((await expectTarget(entry, 'worker')).status, 'doing');
      stack.db.raw.prepare("UPDATE issues SET meta = ? WHERE id = 'I1'").run(parkedMeta);
      const row = await expectTarget(entry, 'worker');
      assert.deepEqual(JSON.parse(String(row.meta)), { result: 'keep this' });
    });

    it(`${entry} rejects a cancelled mutation without unpausing or assigning a parked issue`, async () => {
      stack.db.raw.exec(`
        UPDATE issues SET status = 'todo', assignee_id = NULL WHERE id = 'I1';
        INSERT INTO cancelled_chat_inputs VALUES ('', 'I1', 'cancelled', 1);
      `);
      await expectRejected(entry, { clientMutationId: 'cancelled' }, 409, 'CONFLICT');
    });

    it(`${entry} replays the original receipt after completion without reopening or waking anyone`, async () => {
      const fields = { clientMutationId: 'lost-receipt' };
      const [first, concurrent] = await Promise.all([reply(entry, fields), reply(entry, fields)]);
      assert.equal(first.status, 200, first.raw);
      assert.deepEqual(concurrent.body, first.body);
      assert.equal(issue().status, 'doing');
      assert.equal(issue().assignee_id, 'worker');
      assert.deepEqual(wakeups, ['worker']);
      const actions = stack.db.raw.prepare(`SELECT payload FROM sync_actions
        WHERE entity_type = 'issue' AND entity_id = 'I1' AND op = 'upsert'`).all();
      assert.equal(actions.length, 1);
      assert.equal(JSON.parse(String(actions[0]!.payload)).action, 'reopen');
      assert.equal(JSON.parse(String(actions[0]!.payload)).by, 'user');

      await stack.kernel.handleRequest({
        id: 'close', op: 'issue.update',
        issue: { id: 'I1', status: 'done', updatedBy: 'worker', metaPatch: { closeReason: 'completed' } },
      });
      stack.db.raw.exec("UPDATE actors SET status = 'exited' WHERE id = 'worker'");
      const before = snapshot();
      assert.equal(before.issue.status, 'done');
      const replay = await reply(entry, fields);
      assert.equal(replay.status, 200, replay.raw);
      assert.deepEqual(replay.body, first.body);
      assert.deepEqual(snapshot(), before);
      await expectRejected(entry, { ...fields, text: 'Changed' }, 409, 'CONFLICT');
    });

    it(`${entry} handles completion and worker exit between the gateway read and the Kernel write`, async () => {
      stack.db.raw.exec("UPDATE issues SET status = 'doing', defer_until = NULL, meta = '{}' WHERE id = 'I1'");
      changeBeforeDelivery('worker', `
        UPDATE issues SET status = 'done', meta = '{"closeReason":"completed"}' WHERE id = 'I1';
        UPDATE actors SET status = 'killed' WHERE id = 'worker';
      `);
      const row = await expectTarget(entry, 'agent1');
      assert.equal(row.status, 'doing');
      assert.equal(row.meta, '{}');
      assert.equal(row.assignee_id, 'agent1');
    });


    for (const status of ['doing', 'done', 'cancelled']) {
      it(`${entry} assigns and wakes only the live root when the ${status} issue's worker is unavailable`, async () => {
        for (const state of ['killed', 'closed', 'exited', 'missing', 'unassigned']) {
          const assignee = state === 'unassigned' ? null : state === 'missing' ? 'missing' : 'worker';
          if (assignee === 'worker') stack.db.raw.prepare("UPDATE actors SET status = ? WHERE id = 'worker'").run(state);
          stack.db.raw.prepare(`UPDATE issues SET status = ?, assignee_id = ?,
            defer_until = ?, meta = ? WHERE id = 'I1'`)
            .run(status, assignee, status === 'doing' ? null : -1, parkedMeta);
          const row = await expectTarget(entry, 'agent1', { clientMutationId: state });
          assert.equal(row.assignee_id, 'agent1', state);
          assert.equal(row.status, 'doing', state);
          assert.equal(row.defer_until, null, state);
          assert.deepEqual(JSON.parse(String(row.meta)), { result: 'keep this' }, state);
        }
      });

      it(`${entry} keeps paused assignments on ${status} issues and routes to a coordinator until resumed`, async () => {
        for (const state of ['held']) {
          stack.db.raw.prepare("UPDATE actors SET status = ? WHERE id = 'worker'").run(state);
          stack.db.raw.prepare(`UPDATE issues SET status = ?, created_by = 'worker',
            defer_until = ? WHERE id = 'I1'`).run(status, status === 'doing' ? null : -1);
          const row = await expectTarget(entry, 'agent1');
          assert.equal(row.assignee_id, 'worker');
          assert.equal(row.status, 'doing');
          assert.equal(row.defer_until, null);
          stack.db.raw.exec("UPDATE actors SET status = 'idle' WHERE id = 'worker'");
          await expectTarget(entry, 'worker');
        }
      });
    }

    it(`${entry} cannot resume work without a runnable assignee or root`, async () => {
      stack.db.raw.exec(`
        UPDATE actors SET status = 'killed' WHERE id = 'worker';
        UPDATE actors SET status = 'held' WHERE id = 'agent1';
      `);
      await expectRejected(entry, {}, 409, 'FAILED_PRECONDITION');
      stack.db.raw.exec("UPDATE actors SET status = 'held'");
      await expectRejected(entry, {}, 409, 'FAILED_PRECONDITION');
    });
  }
});
