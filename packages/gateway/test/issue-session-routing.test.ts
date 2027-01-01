import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fetchJson, postJson } from './helpers/http.ts';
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
        draft = path.join(paths.workDir, 'draft.html');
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
    await post('lead', { actorId: 'a' });
    const page = () => postJson(`${stack.baseUrl}/api/deliverables/${encodeURIComponent(draft)}/1/page/reply`,
      { issueId: 'I1', text: 'Polish', clientMutationId: 'page' }, headers);
    const reply = await page();
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.to, 'a');
    assert.deepEqual((await page()).body, reply.body);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM inbox WHERE sender_id='user'").get()?.n, 2);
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
