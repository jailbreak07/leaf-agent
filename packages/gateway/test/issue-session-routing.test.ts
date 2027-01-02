import { BoundaryClient } from '../../runner/src/index.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createStoreEmbedResolver, expandEmbeds, clearLiveActorContextTelemetry, recordLiveActorContextTelemetry, flushLiveActorContextTelemetry } from '../../store/src/index.ts';
import { createWorkerCapabilityProxy } from '../../execd/src/capability/ctx-proxy.ts';
import { runCtxMain } from '../../cli/src/ctx/index.ts';
import { fetchJson, postJson, readSseEvents } from './helpers/http.ts';
import { type GatewayStackHandle, startGatewayStack } from './helpers/stack.ts';

describe('issue sessions', () => {
  let stack: GatewayStackHandle;
  const headers = { Authorization: 'Bearer owner-secret' };
  const post = (verb: string, body: Record<string, unknown>) => postJson(`${stack.baseUrl}/api/issues/I1/${verb}`, body, headers);
  const detail = async () => (await fetchJson(`${stack.baseUrl}/api/issues/I1`, { headers })).body;
  let draft: string;
  beforeEach(async () => {
    stack = await startGatewayStack({
      createWorkDir: true, gatewayOptions: { authPassphrase: 'owner-secret' },
      seed: ({ raw }, paths) => {
        draft = path.join(paths.workDir, 'deliverables', 'I1', 'draft.html');
        fs.mkdirSync(path.dirname(draft), { recursive: true });
        fs.writeFileSync(draft, '<p>Draft</p>');
        raw.exec(`INSERT INTO actors (id,kind,name,status,model,updated_at) VALUES
          ('boss','root','Coordinator','idle',NULL,1), ('a','worker','Alpha','idle','delegate:codex',1),
          ('b','worker','Beta','idle','delegate:claude',1);
          INSERT INTO actor_issues(actor_id,issue_id,created_at) VALUES
          ('a','I1',1),('b','I1',1);
          INSERT INTO actor_issue_sessions(actor_id,issue_id,role,created_at,bound_model) VALUES
          ('a','I1','candidate',1,'delegate:codex'),('b','I1','candidate',1,'delegate:claude');
          INSERT INTO messages_meta (id,actor_id,role,kind,created_at,meta) VALUES
          ('last','a','assistant','assistant',1,'{"externalSessionId":"native-a","continuationKey":"codex"}')`);
        raw.prepare(`INSERT INTO issues(id,num,title,body,status,assignee_id,created_at,updated_at,owner_exposed_at)
          VALUES('I1',1,'Draft',?,'doing','boss',1,1,1)`).run(`![[${draft}]]`);
        raw.prepare(`INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,file_role,message_id,
          from_actor,at,human_exposed_at) VALUES('issue','I1',0,?,'draft.html','html','embed','body','a',1,1)`).run(draft);
      },
    });
  });
  afterEach(async () => stack.cleanup());

  it('moves every unanswered original exactly once without leaking other compact summaries', async () => {
    const db = stack.db.raw;
    await post('lead', { actorId: 'a' });
    db.exec(`INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES
      ('one','a','system','compact','First issue',1,'{"issueId":"I1"}'),
      ('two','a','system','compact','Unrelated issue',2,'{"issueId":"I2"}')`);
    const answered = await post('say', { text: 'Already completed' });
    await stack.gateway.bridge.postInbox({
      targetActorId: 'user', senderId: 'a', kind: 'issue_say', refId: 'I1', payload: { text: 'Finished' },
    });
    const pending = [];
    for (let i = 0; i < 7; i++) {
      pending.push((await post('say', { text: 'Question ' + i })).body.input.seq);
    }
    db.prepare('UPDATE inbox SET drained_at=created_at WHERE seq=?').run(pending[0]);
    const handoff = (target: string) => {
      const row = db.prepare(`SELECT read_urgency,payload FROM inbox WHERE target_actor_id=? AND sender_id='system'
        AND drained_at IS NULL AND json_extract(payload,'$.issueHandoff') IS NOT NULL ORDER BY seq DESC`).get(target)!;
      assert.equal(row.read_urgency, 'now');
      return JSON.parse(String(row.payload));
    };
    assert.equal((await post('lead', { actorId: 'b' })).status, 200);
    const msg = handoff('b');
    assert.deepEqual(msg.issueHandoff.refs, pending.map(n => `![[inbox:a:${n}]]`));
    assert.equal(msg.issueHandoff.compact.summary, 'First issue');
    assert.equal(db.prepare('SELECT target_actor_id FROM inbox WHERE seq=?').get(answered.body.input.seq)?.target_actor_id, 'a');
    assert.equal(db.prepare(`SELECT count(*) n FROM inbox WHERE target_actor_id='a' AND drained_at IS NULL
      AND seq IN (SELECT value FROM json_each(?))`).get(JSON.stringify(pending))?.n, 0);
    assert.equal((await post('lead', { actorId: null })).status, 200);
    assert.deepEqual(handoff('boss').issueHandoff.refs, msg.issueHandoff.refs);
    assert.equal(db.prepare("SELECT count(*) n FROM inbox WHERE target_actor_id='b' AND read_urgency='now' AND drained_at IS NULL").get()?.n, 0);
  });

  it('merges in one transaction and redirects old console and IM replies while retaining receipts', async t => {
    const client = new BoundaryClient(stack.socketPath);
    await client.connect();
    t.after(() => client.close());
    const db = stack.db.raw;
    await post('lead', { actorId: 'a' });
    await client.createIssue({ id: 'I2', title: 'Destination', assigneeId: 'boss', status: 'doing', leadActorId: 'b' });
    const original = { text: 'Original', clientMutationId: 'before' };
    const first = await post('say', original);
    await client.postInbox({ targetActorId: 'user', senderId: 'boss', refId: 'I1', kind: 'issue_say',
      needsReply: true, payload: { text: 'Decision' } });
    db.exec(`UPDATE actors SET workspace_json='{"branch":"feature/topic"}' WHERE id='a';
      CREATE TRIGGER reject_merge BEFORE INSERT ON inbox WHEN json_extract(NEW.payload,'$.issueHandoff.kind')='merge'
      BEGIN SELECT RAISE(ABORT,'rejected'); END`);
    const merge = () => client.request({ op: 'issue.merge', merge: { sourceIds: ['I1'], targetId: 'I2' } });
    await assert.rejects(merge(), /rejected/);
    assert.equal(db.prepare("SELECT lead_actor_id FROM issues WHERE id='I1' AND status='doing'").get()?.lead_actor_id, 'a');
    assert.equal(db.prepare('SELECT count(*) n FROM owner_requests WHERE resolved_at IS NULL').get()?.n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM deliverables WHERE source_id='I2'").get()?.n, 0);
    db.exec('DROP TRIGGER reject_merge');
    await merge();
    assert.equal(db.prepare('SELECT count(*) n FROM owner_requests WHERE resolved_at IS NULL').get()?.n, 0);
    assert.ok(db.prepare("SELECT 1 FROM deliverables WHERE source_id='I2' AND file_path=?").get(draft));
    const payload = JSON.parse(String(db.prepare("SELECT payload FROM inbox WHERE target_actor_id='b' AND ref_id='I2' ORDER BY seq DESC").get()?.payload));
    assert.match(payload.text, /feature\/topic/);
    const expanded = expandEmbeds(payload.text, createStoreEmbedResolver({ db }, {
      viewerActorId: 'b', source: { senderId: 'system', kind: 'message', refId: 'I2', payload },
    }));
    assert.match(expanded.text, /Original/);
    assert.equal((await post('say', original)).body.input.seq, first.body.input.seq);
    const reply = await post('say', { text: 'More', clientMutationId: 'after' });
    assert.equal(reply.body.input.targetActorId, 'b');
    assert.equal(reply.body.input.issueId, 'I2');
    const im = await client.postInbox({ targetActorId: 'boss', senderId: 'im:feishu:owner', refId: 'I1',
      kind: 'issue_say', payload: { issueId: 'I1', text: 'Continue' } });
    assert.ok(db.prepare(`SELECT 1 FROM inbox WHERE seq=? AND ref_id='I2' AND target_actor_id='b'
      AND json_extract(payload,'$.issueId')='I2'`).get(im.inboxSeq));
    assert.equal(db.prepare("SELECT status FROM issues WHERE id='I1'").get()?.status, 'done');
  });

  it('stops the secondary issue only when claimed and preserves the other issue of a mixed turn', async t => {
    const client = new BoundaryClient(stack.socketPath);
    await client.connect();
    t.after(() => client.close());
    const db = stack.db.raw;
    await post('lead', { actorId: 'a' });
    await client.createIssue({ id: 'I2', title: 'Secondary', assigneeId: 'boss', status: 'doing', leadActorId: 'a' });
    db.exec("UPDATE actors SET issue_id='I1' WHERE id='a'");
    const say = (refId: string) => client.postInbox({ senderId: 'user', targetActorId: 'boss', kind: 'issue_say',
      refId, readUrgency: 'now', payload: { text: 'Work' } });
    const stop = async (issueId: string) => (await postJson(`${stack.baseUrl}/api/agents/boss/stop`,
      { workersOnly: true, issueId }, headers)).body.stoppedActors;
    const second = await say('I2');
    const secondary = await client.acquireTurn('a', 'secondary', { inboxSeqs: [second.inboxSeq] });
    assert.ok(secondary.ok);
    assert.deepEqual(await stop('I1'), []);
    assert.deepEqual(await stop('I2'), ['a']);
    if (secondary.ok) await client.releaseTurn('a', 'secondary', secondary.leaseEpoch);
    const one = await say('I1');
    const two = await say('I2');
    assert.ok((await client.acquireTurn('a', 'mixed', { inboxSeqs: [one.inboxSeq, two.inboxSeq] })).ok);
    assert.deepEqual(await stop('I2'), ['a']);
    assert.equal(db.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(one.inboxSeq)?.drained_at, null);
    assert.ok(db.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(two.inboxSeq)?.drained_at);
    assert.notEqual(db.prepare("SELECT status FROM actors WHERE id='a'").get()?.status, 'killed');
  });

  it('expands only the current issue’s original Owner quotes on promotion, handoff and follow-up', async () => {
    const db = stack.db.raw;
    const say = async (text: string) => {
      const response = await post('say', { text });
      const seq = response.body.input?.seq ?? response.body.inboxSeq;
      if (typeof seq === 'number') return seq;
      return Number(db.prepare("SELECT seq FROM inbox WHERE sender_id='user' AND ref_id='I1' ORDER BY seq DESC LIMIT 1").get()?.seq);
    };
    const first = await say('Console original');
    await post('lead', { actorId: 'a' });
    const render = (viewerActorId: string, senderId: string, refId = 'I1') => {
      const sourceRow = db.prepare(`SELECT kind,payload FROM inbox WHERE target_actor_id=? AND sender_id=?
        ORDER BY seq DESC LIMIT 1`).get(viewerActorId, senderId)!;
      const payload = JSON.parse(String(sourceRow.payload));
      const source = { senderId, kind: String(sourceRow.kind), refId, payload };
      return expandEmbeds(payload.text, createStoreEmbedResolver({ db }, { viewerActorId, source })).text;
    };
    assert.match(render('a', 'system'), /Console original/);
    const im = await stack.gateway.bridge.postInbox({
      targetActorId: 'boss', senderId: 'im:feishu:owner', kind: 'issue_say', refId: 'I1', payload: { text: 'IM original' },
    });
    const prior = await say('Previous lead question');
    await post('lead', { actorId: 'b' });
    const text = render('b', 'system');
    assert.match(text, /Console original[\s\S]*IM original[\s\S]*Previous lead question/);
    assert.doesNotMatch(text, /!\[\[inbox:/);
    const other = await stack.gateway.bridge.postInbox({
      targetActorId: 'a', senderId: 'user', kind: 'issue_say', refId: 'I2', payload: { text: 'Other issue' },
    });
    const privateNote = await stack.gateway.bridge.postInbox({
      targetActorId: 'a', senderId: 'boss', kind: 'message', refId: 'I1', payload: { text: 'Private note' },
    });
    const quotes = `![[inbox:boss:${first}]] ![[inbox:a:${im.inboxSeq}]] ![[inbox:${prior}]]`;
    await say(`${quotes} ![[inbox:${other.inboxSeq}]] ![[inbox:a:${privateNote.inboxSeq}]]`);
    const followup = render('b', 'user');
    assert.match(followup, /Console original[\s\S]*IM original[\s\S]*Previous lead question/);
    assert.doesNotMatch(followup, /Other issue|Private note/);
    assert.doesNotMatch(render('b', 'user', 'I2'), /Console original|IM original/);
    await post('lead', { actorId: 'a' });
    assert.doesNotMatch(render('b', 'user'), /Console original|IM original/);
    assert.doesNotMatch(render('b', 'system'), /Console original|IM original/);
  });

  it('routes IM follow-ups and their single passive receipts atomically, even across handoffs', async () => {
    const db = stack.db.raw;
    await post('lead', { actorId: 'a' });
    const send = (channel: string, externalMessageId: string, targetActorId = 'boss') =>
      stack.gateway.adapters.dispatchInbound({
        channel, externalMessageId, conversationId: 'chat', senderId: 'owner', text: 'Continue',
        receivedAt: Date.now(), routeHint: { issueId: 'I1', targetActorId, issueReplyRoute: 'assignee' },
      });
    for (const [channel, status, defer] of [
      ['feishu', 'done', null], ['dingtalk', 'cancelled', null], ['feishu', 'doing', Date.now() + 60000],
    ] as const) {
      db.prepare('UPDATE issues SET status=?,defer_until=?').run(status, defer);
      db.exec("UPDATE actors SET status='exited' WHERE id='a'");
      const result = await send(channel, status);
      assert.deepEqual(db.prepare('SELECT status, defer_until FROM issues').all().map(r => [r.status, r.defer_until]),
        [['doing', null]]);
      const rows = db.prepare(`SELECT seq,target_actor_id,read_urgency,payload FROM inbox WHERE sender_id LIKE 'im:%'
        AND seq>=? ORDER BY seq`).all(result.inboxSeq);
      assert.deepEqual(rows.map(r => [r.target_actor_id, r.read_urgency]), [['a', 'now'], ['boss', 'next']]);
      assert.equal(JSON.parse(String(rows[1]!.payload)).primarySeq, result.inboxSeq);
      assert.equal(JSON.parse(String(rows[0]!.payload)).issueReplyRoute, undefined);
    }
    await post('lead', { actorId: 'b' });
    db.exec("UPDATE issues SET status='done'");
    const replay = await send('feishu', 'done', 'b');
    assert.equal(db.prepare('SELECT target_actor_id FROM inbox WHERE seq=?').get(replay.inboxSeq)?.target_actor_id, 'a');
    assert.equal(db.prepare('SELECT status FROM issues').get()?.status, 'done');
    assert.equal(db.prepare("SELECT count(*) n FROM inbox WHERE sender_id LIKE 'im:%'").get()?.n, 6);
    const fresh = await send('dingtalk', 'new', 'a');
    assert.equal(db.prepare('SELECT target_actor_id FROM inbox WHERE seq=?').get(fresh.inboxSeq)?.target_actor_id, 'b');
    db.exec("UPDATE issues SET status='done', lead_actor_id=NULL, assignee_id='boss'");
    await send('feishu', 'unassigned-done', 'boss');
    assert.equal(db.prepare('SELECT status FROM issues').get()?.status, 'doing');
  });

  it('reopens to the original session, coalesces running retries and honors one-off root routing', async () => {
    const db = stack.db.raw;
    const promote = await post('lead', { actorId: 'a' });
    assert.equal(promote.status, 200, JSON.stringify(promote.body));
    assert.equal((await detail()).lead_actor_id, 'a');
    for (const [status, actor] of [['done', 'exited'], ['cancelled', 'running']] as const) {
      db.prepare("UPDATE issues SET status=? WHERE id='I1'").run(status);
      db.prepare("UPDATE actors SET status=? WHERE id='a'").run(actor);
      const input = { text: 'Continue', clientMutationId: status };
      const [one, two] = await Promise.all([post('say', input), post('say', input)]);
      assert.equal(one.status, 200, JSON.stringify(one.body));
      assert.deepEqual(one.body, two.body);
      assert.equal(one.body.input.targetActorId, 'a');
      const rows = db.prepare("SELECT * FROM inbox WHERE json_extract(payload,'$.clientMutationId')=? ORDER BY seq").all(status);
      assert.deepEqual(rows.map(row => [row.target_actor_id, row.read_urgency]), [['a', 'now'], ['boss', 'next']]);
      assert.equal((await detail()).status, 'doing');
    }
    assert.equal(db.prepare("SELECT json_extract(meta,'$.externalSessionId') sid FROM messages_meta WHERE id='last'").get()?.sid, 'native-a');
    assert.equal((await post('say', { route: 'root', text: 'Coordinate' })).body.input.targetActorId, 'boss');
    assert.equal((await detail()).lead_actor_id, 'a');
  });

  it('projects the bound lead and epoch on bootstrap and SSE, including worker CLI signal changes', async () => {
    const bootstrap = async () => (await fetchJson(`${stack.baseUrl}/api/bootstrap`, { headers })).body;
    const summary = async () => (await bootstrap()).openIssues.find(row => row.id === 'I1');
    const signal = async (since: number) => {
      const [frame] = await readSseEvents(`${stack.baseUrl}/api/sync/stream?since=${since}`, {
        headers, count: 1, predicate: ev => ev.event === 'sync' && ev.data.entityType === 'issue' && ev.data.entityId === 'I1',
      });
      return frame.data.payload;
    };
    const before = await bootstrap();
    assert.equal((await post('lead', { actorId: 'a' })).status, 200);
    for (const row of [await summary(), await signal(before.seq)]) {
      assert.equal(row.leadActorId, 'a');
      assert.equal(row.leadEpoch, 1);
    }
    const proxy = createWorkerCapabilityProxy({ socketPath: path.join(stack.dir, 'p.sock'),
      upstreamSocketPath: stack.socketPath, actorId: 'a', actorKind: 'worker', parentId: 'boss' });
    await proxy.start();
    try {
      for (const expected of ['notify', 'needs_decision']) {
        const since = (await bootstrap()).seq;
        const res = await runCtxMain(['issue', 'say', 'I1', expected, '--to', 'user',
          ...(expected === 'notify' ? [] : ['--needs-reply'])], {
          cwd: stack.dir, env: { HOME: stack.dir, LEAF_ACTOR_ID: 'a', LEAF_CTX_PROXY_SOCK: proxy.socketPath },
        });
        assert.equal(res.exitCode, 0, res.stderr);
        const update = await signal(since);
        assert.equal(update.ownerSignal, expected);
        assert.equal(update.leadActorId, 'a');
      }
    } finally {
      await proxy.close();
    }
    const since = (await bootstrap()).seq;
    assert.equal((await post('lead', { actorId: 'b' })).status, 200);
    for (const row of [await summary(), await signal(since)]) {
      assert.equal(row.leadActorId, 'b');
      assert.equal(row.leadEpoch, 2);
    }
  });

  it('projects producedByActorId when issue and deliverable rows use different path forms', async () => {
    const db = stack.db.raw;
    db.prepare("UPDATE deliverables SET file_path='deliverables/I1/draft.html' WHERE source_kind='issue' AND source_id='I1'").run();
    const artifact = (await detail()).artifactTabs[0];
    assert.equal(artifact.producedByActorId, 'a');
  });

  it('invalidates warm detail for new bindings, actor changes, events and committed or live lead usage', async () => {
    const db = stack.db.raw;
    const ids = async () => (await detail()).issueSessions.map(s => s.id).sort();
    assert.deepEqual(await ids(), ['a', 'b']);
    await stack.gateway.bridge.upsertActor({ id: 'c', name: 'New', kind: 'worker', parentId: 'boss',
      issueId: 'I1', issueRole: 'candidate', requireOpenIssue: true });
    assert.deepEqual(await ids(), ['a', 'b', 'c']);
    db.exec("UPDATE actors SET status='killed' WHERE id='c'");
    assert.deepEqual(await ids(), ['a', 'b']);
    db.exec("UPDATE actors SET status='idle' WHERE id='c'");
    assert.deepEqual(await ids(), ['a', 'b', 'c']);
    db.exec("UPDATE actors SET model='other' WHERE id='c'");
    assert.deepEqual(await ids(), ['a', 'b']);
    db.exec("UPDATE actor_issue_sessions SET bound_model='other' WHERE actor_id='c'");
    assert.deepEqual(await ids(), ['a', 'b', 'c']);
    assert.equal((await post('lead', { actorId: 'a' })).status, 200);
    assert.equal((await detail()).sessionEvents[0].kind, 'promotion');
    db.exec("UPDATE issue_session_events SET kind='handoff' WHERE issue_id='I1'");
    assert.equal((await detail()).sessionEvents[0].kind, 'handoff');
    const usage = async () => (await detail()).issueSessions[0].usedPct;
    assert.equal(await usage(), undefined);
    const setTokens = (n: number) => db.prepare("UPDATE messages_meta SET meta=json_set(meta,'$.contextTokens',?) WHERE id='last'").run(n);
    setTokens(20000);
    const initial = await usage();
    assert.ok(initial > 0);
    setTokens(40000);
    const committed = await usage();
    assert.ok(committed > initial);
    const scope = { actorId: 'a', dbPath: stack.dbPath };
    try {
      recordLiveActorContextTelemetry({ ...scope, contextTokens: 90000, turnId: 'current' });
      assert.ok(await usage() > committed);
    } finally {
      clearLiveActorContextTelemetry(scope);
      await flushLiveActorContextTelemetry();
    }
    assert.equal(await usage(), committed);
  });

  it('keeps resumable native, view and idle-archived sessions visible, excluding lost and held sessions', async () => {
    const db = stack.db.raw;
    db.exec(`UPDATE actors SET status='exited' WHERE kind='worker';
      UPDATE messages_meta SET meta=json_set(meta,'$.contextTokens',40000) WHERE id='last'`);
    const sessions = async () => (await detail()).issueSessions.map(s => s.id).sort();
    assert.deepEqual(await sessions(), ['a']);
    db.exec(`INSERT INTO view_entries(actor_id, entry_id, entry_kind, position, created_at, updated_at)
      VALUES('b','step','assistant',1,1,1)`);
    assert.deepEqual(await sessions(), ['a', 'b']);
    db.exec("UPDATE view_entries SET active=0; UPDATE actors SET status='closed' WHERE id='b'");
    assert.deepEqual(await sessions(), ['a']);
    db.exec("INSERT INTO idle_worker_archives VALUES('b',1)");
    assert.deepEqual(await sessions(), ['a', 'b']);
    db.exec("UPDATE actors SET hold_reason='paused' WHERE id='b'");
    assert.deepEqual(await sessions(), ['a']);
    assert.equal((await post('lead', { actorId: 'a' })).status, 200);
    const [lead] = (await detail()).issueSessions;
    assert.ok(lead.usedPct > 0);
    for (const status of ['closed', 'exited']) {
      db.prepare("UPDATE actors SET status=? WHERE id='a'").run(status);
      const [dormant] = (await detail()).issueSessions;
      assert.equal(dormant.id, 'a');
      assert.equal(dormant.model, 'delegate:codex');
      assert.equal(dormant.usedPct, lead.usedPct);
      assert.equal((await post('say', { text: status })).body.input.targetActorId, 'a');
    }
  });

  it('settles only seen requests once while copying both directions to root', async () => {
    const initial = await detail();
    assert.equal(initial.artifactTabs[0].producedByActorId, 'a');
    assert.equal(initial.issueSessions.length, 2);
    await post('lead', { actorId: 'a' });
    assert.equal((await detail()).issueSessions.length, 1);
    const ask = (text: string) => stack.gateway.bridge.postInbox({
      targetActorId: 'user', senderId: 'a', kind: 'issue_say', refId: 'I1', needsReply: true, payload: { text },
    });
    const seen = await ask('First question');
    await ask('Later question');
    const input = { text: 'Answer', clientMutationId: 'once', seenRequestSeqs: [seen.inboxSeq] };
    const answer = await post('say', input);
    assert.equal(answer.status, 200, answer.raw);
    assert.deepEqual((await post('say', input)).body, answer.body);
    const db = stack.db.raw;
    assert.deepEqual(db.prepare('SELECT resolved_reason FROM owner_requests ORDER BY inbox_seq').all()
      .map(row => row.resolved_reason), ['answered', null]);
    assert.deepEqual(db.prepare("SELECT read_urgency FROM inbox WHERE target_actor_id='boss' ORDER BY seq").all()
      .map(row => row.read_urgency), ['next', 'next', 'next']);
    assert.equal((await detail()).owner_signal, 'needs_decision');
  });

  it('rolls the primary back when the passive receipt cannot be recorded', async () => {
    await post('lead', { actorId: 'a' });
    stack.db.raw.exec(`UPDATE issues SET status='done';
      CREATE TRIGGER reject_cc BEFORE INSERT ON inbox WHEN NEW.target_actor_id='boss'
      BEGIN SELECT RAISE(ABORT,'cannot write receipt'); END`);
    assert.notEqual((await post('say', { text: 'Continue' })).status, 200);
    assert.equal((await detail()).status, 'done');
    assert.equal(stack.db.raw.prepare("SELECT COUNT(*) n FROM inbox WHERE sender_id='user'").get()?.n, 0);
  });

  it('keeps page replies correlated, includes bare Owner references on handoff, and falls back on incompatible state', async () => {
    const db = stack.db.raw;
    db.exec(`UPDATE actors SET status='running' WHERE id='a';
      INSERT INTO turn_attempts (attempt_id,actor_id,turn_id,lease_epoch,status,started_at,updated_at)
      VALUES('old','a','turn',1,'running',1,1)`);
    await post('lead', { actorId: 'a' });
    assert.equal(db.prepare("SELECT fenced_attempt FROM actor_issue_sessions WHERE actor_id='a'").get()?.fenced_attempt, 'old');
    const page = () => postJson(`${stack.baseUrl}/api/deliverables/${encodeURIComponent(draft)}/1/page/reply`,
      { issueId: 'I1', text: 'Polish', clientMutationId: 'page' }, headers);
    const reply = await page();
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.to, 'a');
    assert.deepEqual((await page()).body, reply.body);
    const rows = db.prepare(`SELECT target_actor_id,read_urgency,json_extract(payload,'$.primarySeq') primary_seq
      FROM inbox WHERE sender_id='user' ORDER BY seq`).all();
    assert.deepEqual(rows.map(r => [r.target_actor_id, r.read_urgency, r.primary_seq]),
      [['a', 'now', null], ['boss', 'next', reply.body.inboxSeq]]);
    await post('lead', { actorId: 'b' });
    const payload = JSON.parse(String(db.prepare("SELECT payload FROM inbox WHERE target_actor_id='b' ORDER BY seq DESC LIMIT 1").get()?.payload));
    assert.ok(payload.text.split('\n').includes(`![[inbox:a:${reply.body.inboxSeq}]]`));
    assert.deepEqual(payload.issueHandoff.files, [draft]);
    assert.equal(payload.issueHandoff.prior, 'a');
    db.exec("UPDATE actors SET model='delegate:codex' WHERE id='b'");
    assert.equal((await post('say', { text: 'Again' })).body.input.targetActorId, 'boss');
    const issue = await detail();
    assert.equal(issue.lead_actor_id, null);
    assert.equal(issue.lead_epoch, 3);
    assert.equal(issue.sessionEvents.at(-1).kind, 'fallback');
  });
});
