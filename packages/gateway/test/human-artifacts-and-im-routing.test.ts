import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { resolveGatewayFeishuConfig } from '../../adapter-feishu/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { ownerInboxSqlPredicate } from '../../platform/src/index.ts';
import {
  ReadOnlyStoreContext,
  deliveredInboxSqlPredicate,
  mapFormatToArtifactKind,
  queryHumanEmbeddedArtifacts,
} from '../../store/src/index.ts';
import {
  GatewayRoStore,
  ImAdapterRegistry,
  ImStateStore,
  UnixKernelBridge,
  inboundToInboxPost,
  type ImInboundMessage,
} from '../src/index.ts';
import { toCompatSyncActions } from '../src/routes/sync-vnext-compat.ts';
import { seedDefaultActors as seedActors } from './helpers/fixtures.ts';
import { fetchJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir, makeTmpEnv } from './helpers/tmp.ts';

const tmpDirs: string[] = [];
function trackTmpDir(prefix: string): string {
  const dir = makeTmpDir(prefix);
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeInbound(overrides: Partial<ImInboundMessage> = {}): ImInboundMessage {
  return {
    channel: 'feishu',
    externalMessageId: 'om_test_1',
    conversationId: 'oc_chat_1',
    senderId: 'ou_owner',
    senderName: 'Owner',
    text: '同意推进',
    receivedAt: Date.now() - 100,
    ...overrides,
  };
}

describe('Control-Plane Routing, Handled Issues, Human Embedded Artifacts & Sync Compat', () => {
  it('kernel issue.update preserves the executor on exposure; dead actors fall back to root; silent CC hidden from feed/replies', async () => {
    const now = Date.now();
    const stack = await startGatewayStack({
      prefix: 'leaf-routing-artifacts-',
      seed: (db) => {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, parent_id, budget_cents, spent_cents, updated_at)
             VALUES ('root', 'root', 'Master', 'idle', NULL, -1, 0, ?),
                    ('w-dead-prev', 'worker', 'DeadPrev', 'killed', 'root', -1, 0, ?),
                    ('w-dead-creator', 'worker', 'DeadCreator', 'exited', 'root', -1, 0, ?),
                    ('w-live-worker', 'worker', 'LiveWorker', 'idle', 'root', -1, 0, ?)`,
          )
          .run(now, now, now, now);
      },
      kernelOptions: { groupCommitMs: 2 },
      gatewayOptions: { authPassphrase: 'owner-secret', editorToken: 'editor-secret' },
    });

    const { db, kernel, baseUrl } = stack;
    const ownerHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };

    try {
      const createRes = await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          id: 'I510',
          num: 510,
          title: 'Kernel executor retention',
          assignee_id: 'w-live-worker',
          created_by: 'w-live-worker',
        }),
      });
      assert.equal(createRes.status, 201);

      const kUpd = (await kernel.handleRequest({
        id: '1',
        op: 'issue.update',
        issue: { id: 'I510', exposeToOwner: true, status: 'doing' },
      })) as { id: string; seq: number };
      assert.equal(kUpd.id, 'I510');
      const row3510 = db.raw.prepare(`SELECT meta FROM issues WHERE id = 'I510'`).get() as { meta: string };
      assert.equal(JSON.parse(row3510.meta).previousAssignee, undefined);

      const ownerReply = await fetchJson(`${baseUrl}/api/issues/I510/say`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ text: 'Looks good, proceed' }),
      });
      assert.equal(ownerReply.status, 200);
      const replyInput = ownerReply.body.input as { targetActorId: string; targetActorIds: string[]; ccActorIds: string[] };
      assert.equal(replyInput.targetActorId, 'w-live-worker');
      assert.deepEqual(replyInput.targetActorIds, ['w-live-worker']);
      assert.deepEqual(replyInput.ccActorIds, ['root']);

      const apprInbox = db.raw
        .prepare(`SELECT target_actor_id, read_urgency, payload FROM inbox WHERE ref_id = 'I510' ORDER BY seq ASC`)
        .all() as Array<{ target_actor_id: string; read_urgency: string; payload: string }>;
      assert.equal(apprInbox.length, 2);
      assert.equal(apprInbox[0]!.target_actor_id, 'w-live-worker');
      assert.equal(apprInbox[0]!.read_urgency, 'now');
      assert.equal(apprInbox[1]!.target_actor_id, 'root');
      assert.equal(apprInbox[1]!.read_urgency, 'next');
      assert.equal(JSON.parse(apprInbox[1]!.payload).cc, true);

      const detail = await fetchJson(`${baseUrl}/api/issues/I510`, { headers: ownerHeaders });
      assert.equal(detail.status, 200);
      const replies = detail.body.replies as Array<Record<string, unknown>>;
      assert.equal(replies.length, 1, 'Silent CC row must NOT duplicate Owner reply in issue detail');
      assert.equal(replies[0]!.target_actor_id, 'w-live-worker');

      const feed = await fetchJson(`${baseUrl}/api/feed?limit=20`, { headers: ownerHeaders });
      assert.equal(feed.status, 200);
      const feedItems = (feed.body.feed as Array<Record<string, unknown>>).filter((f) => f.text === 'Looks good, proceed');
      assert.equal(feedItems.length, 1, 'Silent CC row must NOT duplicate Owner reply in feed');

      const close3510 = await fetchJson(`${baseUrl}/api/issues/I510/close`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ reason: 'done' }),
      });
      assert.equal(close3510.status, 200);

      const cDead = await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          id: 'I3511',
          num: 3511,
          title: 'Dead worker fallback test',
          assignee_id: 'w-dead-prev',
          created_by: 'w-dead-creator',
          meta: { previousAssignee: 'w-dead-prev' },
        }),
      });
      assert.equal(cDead.status, 201);

      const sayDead = await fetchJson(`${baseUrl}/api/issues/I3511/say`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ text: 'Please continue after worker exit' }),
      });
      assert.equal(sayDead.status, 200);
      const sayInput = sayDead.body.input as { targetActorId: string; targetActorIds: string[]; ccActorIds?: string[] };
      assert.equal(sayInput.targetActorId, 'root');
      assert.deepEqual(sayInput.targetActorIds, ['root']);
      assert.equal(sayInput.ccActorIds, undefined, 'Root must not CC itself');

      const boot = await fetchJson(`${baseUrl}/api/bootstrap`, { headers: ownerHeaders });
      assert.equal(boot.status, 200);
      const bootI3511 = (boot.body.openIssues as Array<{ id: string; meta?: Record<string, unknown> }>).find((i) => i.id === 'I3511');
      assert.equal(bootI3511?.meta?.previousAssignee, undefined);

      db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
           VALUES ('I3599', 3599, 'Legacy non-object meta row', '![[/tmp/malformed-ignored.md]]', 'done', 2, 'root', ?, ?, 'null')`,
        )
        .run(now, now);

      await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          id: 'I3512',
          num: 3512,
          title: 'Internal untouched worker issue',
          assignee_id: 'w-live-worker',
          created_by: 'root',
        }),
      });
      const handledRes = await fetchJson(`${baseUrl}/api/issues?state=handled&limit=50`, { headers: ownerHeaders });
      assert.equal(handledRes.status, 200);
      const handledIds = (handledRes.body.issues as Array<{ id: string }>).map((i) => i.id);
      assert.ok(handledIds.includes('I510'), 'Approved/closed owner issue must appear in state=handled');
      assert.ok(handledIds.includes('I3511'), 'Owner reply without pending requests appears in handled');
      assert.ok(!handledIds.includes('I3512'), 'Untouched internal agent issue must NOT appear in state=handled');

      await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          id: 'I3513',
          num: 3513,
          title: 'Open human report',
          assignee_id: 'root',
          body: [
            'Main report: ![[/tmp/report-open.md|Open Report]]',
            'Plain link ignored: [[/tmp/plain-only.md]]',
            'Inline code ignored: `![[/tmp/inline-code.md]]`',
            '```md',
            '![[/tmp/inside-code-fence.md]]',
            '```',
          ].join('\n'),
        }),
      });
      await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          id: 'I3514',
          num: 3514,
          title: 'Closed human report',
          assignee_id: 'root',
          status: 'done',
          body: 'Closed dashboard: ![[/tmp/report-closed.html]]',
        }),
      });
      await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          id: 'I3515',
          num: 3515,
          title: 'Internal agent-only embed',
          assignee_id: 'w-live-worker',
          created_by: 'root',
          body: 'Internal scratch: ![[/tmp/internal-agent.md]]',
        }),
      });

      const artRes = await fetchJson(`${baseUrl}/api/artifacts`, { headers: ownerHeaders });
      assert.equal(artRes.status, 200);
      const artItems = artRes.body.items as Array<{ path: string; label: string; kind: string; issueId: string }>;
      const artPaths = artItems.map((a) => a.path);
      assert.ok(artPaths.includes('/tmp/report-open.md'), 'Open human issue ![[...]] embed included');
      assert.ok(artPaths.includes('/tmp/report-closed.html'), 'Closed human issue ![[...]] embed included');
      assert.ok(!artPaths.includes('/tmp/plain-only.md'), 'Plain [[...]] non-embed excluded');
      assert.ok(!artPaths.includes('/tmp/inline-code.md'), 'Inline backtick ![[...]] excluded');
      assert.ok(!artPaths.includes('/tmp/inside-code-fence.md'), 'Fenced code ![[...]] excluded');
      assert.ok(!artPaths.includes('/tmp/internal-agent.md'), 'Internal agent-only issue embed excluded');
      const openArt = artItems.find((a) => a.path === '/tmp/report-open.md');
      assert.equal(openArt?.label, 'Open Report');
      assert.equal(openArt?.kind, 'md');
    } finally {
      await stack.cleanup();
    }
  });

  it('resolveGatewayFeishuConfig resolves env Feishu under NODE_TEST_CONTEXT and skips only when skipEnvConfig=true; sync-vnext-compat suppresses note/compact messages', () => {
    const cfgUnderTest = resolveGatewayFeishuConfig({
      env: {
        NODE_TEST_CONTEXT: 'child-v8',
        LEAF_FEISHU_APP_ID: 'cli_under_test',
        LEAF_FEISHU_APP_SECRET: 'sec_under_test',
        LEAF_FEISHU_DEFAULT_CHAT_ID: 'oc_under_test',
      },
      attachmentsDir: '/tmp/a',
      uploadsDir: '/tmp/u',
      workFileRoots: [],
    });
    assert.equal(
      cfgUnderTest.feishu?.appId,
      'cli_under_test',
      'NODE_TEST_CONTEXT must not implicitly disable production env Feishu config resolution',
    );

    const cfgExplicitSkip = resolveGatewayFeishuConfig({
      env: {
        NODE_TEST_CONTEXT: 'child-v8',
        LEAF_FEISHU_APP_ID: 'cli_skipped',
        LEAF_FEISHU_APP_SECRET: 'sec_skipped',
        LEAF_FEISHU_DEFAULT_CHAT_ID: 'oc_skipped',
      },
      skipEnvConfig: true,
      attachmentsDir: '/tmp/a',
      uploadsDir: '/tmp/u',
      workFileRoots: [],
    });
    assert.equal(cfgExplicitSkip.feishu, null, 'explicit skipEnvConfig=true must skip env Feishu config load');

    const cfgExplicitEnv = resolveGatewayFeishuConfig({
      env: {
        LEAF_FEISHU_APP_ID: 'cli_explicit',
        LEAF_FEISHU_APP_SECRET: 'sec_explicit',
        LEAF_FEISHU_DEFAULT_CHAT_ID: 'oc_explicit',
      },
      attachmentsDir: '/tmp/a',
      uploadsDir: '/tmp/u',
      workFileRoots: [],
    });
    assert.equal(cfgExplicitEnv.feishu?.appId, 'cli_explicit');

    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-note-filter-');
    const db = openKernelDb(dbPath);
    const now = Date.now();
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'Master', 'idle', -1, 0, ?)`,
        )
        .run(now);
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, meta, created_at)
           VALUES ('note-1', 'root', 'assistant', 'note', 'create', NULL, 2, 0, '{}', ?),
                  ('cmp-1', 'root', 'system', 'compact', 'handoff summary', NULL, 5, 0, '{}', ?),
                  ('say-1', 'root', 'assistant', 'say', 'Hello Owner', NULL, 4, 0, '{}', ?)`,
        )
        .run(now, now + 1, now + 2);

      const roStore = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const mapped = toCompatSyncActions(roStore, [
          { seq: 1, ts: now, entity_type: 'message', entity_id: 'note-1', op: 'upsert', payload: { kind: 'note', summary: 'create' } },
          { seq: 2, ts: now + 1, entity_type: 'message', entity_id: 'cmp-1', op: 'upsert', payload: { kind: 'compact', summary: 'handoff summary' } },
          { seq: 3, ts: now + 2, entity_type: 'message', entity_id: 'say-1', op: 'upsert', payload: { kind: 'say', summary: 'Hello Owner' } },
        ]);
        assert.equal(mapped[0]!.op, 'delete');
        assert.ok(String(mapped[0]!.entityId).startsWith('internal:message:note-1'));
        assert.equal(mapped[1]!.op, 'delete');
        assert.ok(String(mapped[1]!.entityId).startsWith('internal:message:cmp-1'));
        assert.equal(mapped[2]!.op, 'upsert');
        assert.equal(mapped[2]!.entityId, 'say-1');
      } finally {
        roStore.close();
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('queryHumanEmbeddedArtifacts Owner-visible issue_say embeds, strict gating, dedup & index plan', () => {
  it('discovers ![[...]] embeds in agent->user and Owner-authored issue_say replies (open & closed) while preserving issue attribution and labels', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-ha-basic-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedActors(kdb, now);
        const insIssue = kdb.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, ?, 1, ?, NULL, ?, ?, '{}')`,
        );
        insIssue.run('I101', 101, 'Open Reply-Only Report', 'Plain summary without embeds', 'doing', 'agent1', now, now + 10);
        insIssue.run('I102', 102, 'Closed Reply-Only Report', 'Closed issue plain body', 'done', 'agent1', now, now + 20);
        insIssue.run('I103', 103, 'Body Exposed Via Reply', 'Spec: ![[/tmp/i103-body-spec.md|Body Spec]]', 'doing', 'agent1', now, now + 30);

        const insInbox = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?)`,
        );
        insInbox.run(
          'user', 'agent1', 'issue_say', 'I101',
          JSON.stringify({
            text: [
              'Report ready:',
              '![[/tmp/i101-dashboard.html|Exec Dashboard]]',
              '![[deliverables/I101/findings.md|Findings]]',
              'Plain link ignored: [[/tmp/i101-plain-link.md]]',
              'Inline code ignored: `![[/tmp/i101-inline.html]]`',
              '```md',
              '![[/tmp/i101-fenced.md]]',
              '```',
            ].join('\n'),
          }),
          now + 100, now + 100, now + 100,
        );
        insInbox.run('agent1', 'user', 'issue_say', 'I102', JSON.stringify({ text: 'Owner upload: ![[/tmp/i102-owner-notes.md|Owner Notes]]' }), now + 200, now + 200, now + 200);
        insInbox.run('agent1', 'im:channel:ou_owner_42', 'issue_say', 'I102', JSON.stringify({ text: 'IM chart: ![[/tmp/i102-im-chart.png]]' }), now + 250, now + 250, now + 250);
        insInbox.run('user', 'agent1', 'issue_say', 'I103', JSON.stringify({ text: 'Ready for your review.' }), now + 300, now + 300, now + 300);
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const items = ro.listHumanEmbeddedArtifacts();
        const byPath = new Map(items.map((it) => [it.path, it]));
        assert.deepEqual(items.map((it) => it.path), [
          '/tmp/i102-im-chart.png',
          '/tmp/i102-owner-notes.md',
          '/tmp/i101-dashboard.html',
          'deliverables/I101/findings.md',
          '/tmp/i103-body-spec.md',
        ]);

        const dash = byPath.get('/tmp/i101-dashboard.html')!;
        assert.equal(dash.issueId, 'I101');
        assert.equal(dash.issueTitle, 'Open Reply-Only Report');
        assert.equal(dash.issueStatus, 'doing');
        assert.equal(dash.label, 'Exec Dashboard');
        assert.equal(dash.kind, 'html');
        assert.equal(dash.updatedAt, now + 100);

        const rel = byPath.get('deliverables/I101/findings.md')!;
        assert.equal(rel.issueId, 'I101');
        assert.equal(rel.label, 'Findings');
        assert.equal(rel.kind, 'md');

        const ownerNote = byPath.get('/tmp/i102-owner-notes.md')!;
        assert.equal(ownerNote.issueId, 'I102');
        assert.equal(ownerNote.issueStatus, 'done');
        assert.equal(ownerNote.label, 'Owner Notes');

        const imImg = byPath.get('/tmp/i102-im-chart.png')!;
        assert.equal(imImg.issueId, 'I102');
        assert.equal(imImg.kind, 'image');

        assert.equal(byPath.has('/tmp/i101-plain-link.md'), false);
        assert.equal(byPath.has('/tmp/i101-inline.html'), false);
        assert.equal(byPath.has('/tmp/i101-fenced.md'), false);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('strictly excludes internal agent/worker replies, cc=1 copies, cancelled/future replies, non-issue_say kinds, orphan refs, and unsafe paths', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-ha-security-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedActors(kdb, now);
        const insIssue = kdb.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, 'Body', 'doing', 1, ?, NULL, ?, ?, '{}')`,
        );
        insIssue.run('I201', 201, 'Human Issue', 'agent1', now, now);
        kdb.raw.exec("UPDATE issues SET owner_exposed_at=updated_at WHERE id='I201'");
        insIssue.run('I202', 202, 'Internal Issue', 'agent1', now, now);

        const insInbox = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?)`,
        );
        insInbox.run('agent1', 'del-worker-w1', 'issue_say', 'I201', JSON.stringify({ text: '![[/tmp/leak-worker-on-human.md]]' }), now + 1, now + 1, now + 1);
        insInbox.run('agent1', 'agent1', 'issue_say', 'I202', JSON.stringify({ text: '![[/tmp/leak-internal-self.md]]' }), now + 2, now + 2, now + 2);
        insInbox.run('user', 'agent1', 'issue_say', 'I201', JSON.stringify({ text: '![[/tmp/leak-cc.md]]', cc: 1 }), now + 3, now + 3, now + 3);
        insInbox.run('user', 'agent1', 'issue_say', 'I201', JSON.stringify({ text: '![[/tmp/leak-cancelled.md]]', cancelled: 1 }), now + 4, null, now + 4);
        insInbox.run('user', 'agent1', 'issue_say', 'I201', JSON.stringify({ text: '![[/tmp/leak-sched-cancelled.md]]', _schedule: { cancelled: 1 } }), now + 5, null, now + 5);
        insInbox.run('user', 'agent1', 'issue_say', 'I201', JSON.stringify({ text: '![[/tmp/leak-predue-cancelled.md]]' }), now + 50_000, now + 100, now + 6);
        insInbox.run('user', 'agent1', 'issue_say', 'I201', JSON.stringify({ text: '![[/tmp/future-scheduled.html]]' }), now + 60_000, null, now + 7);
        insInbox.run('user', 'agent1', 'delegate', 'I201', JSON.stringify({ text: '![[/tmp/leak-delegate.md]]' }), now + 8, now + 8, now + 8);
        insInbox.run('user', 'agent1', 'message', 'I201', JSON.stringify({ text: '![[/tmp/leak-message.md]]' }), now + 9, now + 9, now + 9);
        insInbox.run('user', 'agent1', 'issue_say', 'I9999', JSON.stringify({ text: '![[/tmp/leak-orphan.md]]' }), now + 10, now + 10, now + 10);
        insInbox.run(
          'user', 'agent1', 'issue_say', 'I201',
          JSON.stringify({
            text: [
              '![[~/.ssh/id_rsa]]',
              '![[/srv/app/.env]]',
              '![[/tmp/../etc/passwd]]',
              '![[/proc/self/environ]]',
              '![[file:///etc/hosts]]',
              '![[/alias-secret/id_rsa]]',
              '![[/tmp/safe-report.html|Safe Report]]',
            ].join('\n'),
          }),
          now + 11, now + 11, now + 11,
        );
      });

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir, excludeClosedFromUnread: true });
      try {
        const beforeDue = queryHumanEmbeddedArtifacts(ctx, {
          nowMs: now + 1_000,
          normOpts: { aliases: { '/alias-secret': '~/.ssh' } },
        });
        assert.deepEqual(beforeDue.map((it) => it.path), ['/tmp/safe-report.html']);

        const afterDue = queryHumanEmbeddedArtifacts(ctx, {
          nowMs: now + 60_000,
          normOpts: { aliases: { '/alias-secret': '~/.ssh' } },
        });
        assert.deepEqual(afterDue.map((it) => it.path), ['/tmp/safe-report.html', '/tmp/future-scheduled.html']);
      } finally {
        ctx.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates canonical path equivalents across body and issue_say, prefers newest mention, and applies ?q= before deduplication', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-ha-dedup-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedActors(kdb, now);
        const insIssue = kdb.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, owner_exposed_at, parent_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, 'doing', 1, 1, NULL, ?, ?, '{}')`,
        );
        insIssue.run('I301', 301, 'Alpha Architecture Review', 'Body draft: ![[/tmp/leaf-test/LeafAgent/projects/Master/deliverables/I301/shared.html|Body Draft]]', now, now + 100);
        insIssue.run('I302', 302, 'Beta Weekly Digest', 'Digest: ![[local:~/LeafAgent/projects/Master/deliverables/I301/shared.html|Beta Digest]]', now, now + 500);
        kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES ('user', 'agent1', 'issue_say', 'I301', ?, 'normal', ?, ?, ?)`,
          )
          .run(JSON.stringify({ text: 'Updated deck: ![[~/LeafAgent/projects/Master/deliverables/I301/shared.html|Alpha Final]]' }), now + 200, now + 200, now + 200);
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const all = ro.listHumanEmbeddedArtifacts();
        assert.equal(all.length, 1);
        assert.equal(all[0]!.issueId, 'I302');
        assert.equal(all[0]!.label, 'Beta Digest');

        const alpha = ro.listHumanEmbeddedArtifacts({ q: 'alpha' });
        assert.equal(alpha.length, 1);
        assert.equal(alpha[0]!.issueId, 'I301');
        assert.equal(alpha[0]!.label, 'Alpha Final');
        assert.equal(alpha[0]!.updatedAt, now + 200);

        kdb.inTransaction(() => {
          const insInbox = kdb.raw.prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES ('user', 'agent1', 'issue_say', 'I302', ?, 'normal', ?, ?, ?)`,
          );
          insInbox.run(JSON.stringify({ body: 'Reply v1: ![[/tmp/i302-seq1.md|Seq 1]]' }), now + 500, now + 500, now + 500);
          insInbox.run(JSON.stringify({ summary: 'Reply v2: ![[/tmp/i302-seq2.md|Seq 2]]' }), now + 500, now + 500, now + 500);
        });
        assert.deepEqual(ro.listHumanEmbeddedArtifacts().map((it) => it.label), ['Seq 2', 'Seq 1', 'Beta Digest']);
        assert.deepEqual(ro.listHumanEmbeddedArtifacts({ limit: 2 }).map((it) => it.label), ['Seq 2', 'Seq 1']);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses idx_inbox_ref_id without full SCAN inbox and sustains low latency under thousands of noise inbox rows', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-ha-perf-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedActors(kdb, now);
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
             VALUES ('I401', 401, 'Perf Target Issue', 'No body embed', 'doing', 1, 'agent1', NULL, ?, ?, '{}')`,
          )
          .run(now, now);

        const insNoise = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?)`,
        );
        for (let i = 0; i < 3000; i += 1) {
          const ts = now + i;
          insNoise.run('agent1', 'del-worker-w1', i % 2 === 0 ? 'message' : 'alarm', null, '{"text":"noise"}', ts, ts, ts);
        }
        insNoise.run('user', 'agent1', 'issue_say', 'I401', JSON.stringify({ text: 'Final: ![[/tmp/perf-report.html|Perf Report]]' }), now + 4000, now + 4000, now + 4000);
      });

      const nonCcSql = `(NOT json_valid(ib.payload) OR COALESCE(json_extract(ib.payload, '$.cc'), 0) != 1)`;
      const deliveredSql = deliveredInboxSqlPredicate('ib');
      const ownerPredSql = ownerInboxSqlPredicate('ib');
      const planRows = kdb.raw
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT ib.seq, ib.payload, ib.created_at, i.id, i.num, i.title, i.status
           FROM inbox ib
           JOIN issues i ON i.id = ib.ref_id
           WHERE ib.ref_id IS NOT NULL
             AND ib.kind = 'issue_say'
             AND instr(ib.payload, '![[') > 0
             AND ${nonCcSql}
             AND ${deliveredSql}
             AND (ib.target_actor_id = 'user' OR ${ownerPredSql})`,
        )
        .all(now + 5000) as Array<{ detail: string }>;
      const planText = planRows.map((r) => r.detail).join('\n');
      assert.match(planText, /USING INDEX idx_inbox_ref_id/i, `expected idx_inbox_ref_id in plan:\n${planText}`);
      assert.doesNotMatch(planText, /\bSCAN\s+ib\b/i, `must not full-scan inbox:\n${planText}`);

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const t0 = performance.now();
        const items = ro.listHumanEmbeddedArtifacts();
        const elapsedMs = performance.now() - t0;
        assert.equal(items.length, 1);
        assert.equal(items[0]!.path, '/tmp/perf-report.html');
        assert.equal(items[0]!.issueId, 'I401');
        assert.ok(elapsedMs < 200, `expected fast query (<200ms), got ${elapsedMs.toFixed(2)}ms`);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies all 9 HumanArtifactKind categories including pdf and binary and filters each kind cleanly', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-ha-i910-kinds-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    const baseDir = path.join(dir, 'deliverables', 'I910');
    const samples = [
      { file: 'report.pdf', kind: 'pdf', format: 'pdf' },
      { file: 'archive.zip', kind: 'binary', format: 'other' },
      { file: 'notes.txt', kind: 'txt', format: 'other' },
      { file: 'metrics.csv', kind: 'csv', format: 'csv' },
      { file: 'app.ts', kind: 'code', format: 'other' },
      { file: 'fix.patch', kind: 'diff', format: 'other' },
      { file: 'guide.md', kind: 'md', format: 'md' },
      { file: 'index.html', kind: 'html', format: 'html' },
      { file: 'chart.png', kind: 'image', format: 'image' },
    ] as const;
    try {
      kdb.inTransaction(() => {
        seedActors(kdb, now);
        const body = samples.map((s) => `![[${path.join(baseDir, s.file)}]]`).join('\n');
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, owner_exposed_at, parent_id, created_at, updated_at, meta)
             VALUES ('I910', 910, 'All 9 Artifact Kinds', ?, 'done', 1, 'agent1', ?, NULL, ?, ?, '{}')`,
          )
          .run(body, now, now, now + 10);
      });

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir, excludeClosedFromUnread: true });
      try {
        const all = queryHumanEmbeddedArtifacts(ctx, { nowMs: now + 1_000 });
        assert.equal(all.length, samples.length);
        const byName = new Map(all.map((it) => [it.name, it]));
        for (const s of samples) {
          const item = byName.get(s.file);
          assert.ok(item, `expected ${s.file} in unfiltered list`);
          assert.equal(item.kind, s.kind, `expected ${s.file} kind=${s.kind}`);
          assert.equal(item.format, s.format, `expected ${s.file} format=${s.format}`);
        }

        for (const s of samples) {
          const filtered = queryHumanEmbeddedArtifacts(ctx, { kind: s.kind, nowMs: now + 1_000 });
          assert.equal(filtered.length, 1, `expected kind=${s.kind} to match exactly 1 item`);
          assert.equal(filtered[0]!.name, s.file);
          assert.equal(filtered[0]!.kind, s.kind);
        }

        // Case-insensitive kind filter support
        assert.deepEqual(
          queryHumanEmbeddedArtifacts(ctx, { kind: 'PDF', nowMs: now + 1_000 }).map((it) => it.name),
          ['report.pdf'],
        );
        assert.deepEqual(
          queryHumanEmbeddedArtifacts(ctx, { kind: 'BINARY', nowMs: now + 1_000 }).map((it) => it.name),
          ['archive.zip'],
        );
      } finally {
        ctx.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies compound archives, installers, office binaries, and uppercase PDF across embeds and deliverables table', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-ha-i910-binary-variants-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    const baseDir = path.join(dir, 'deliverables', 'I911');
    try {
      kdb.inTransaction(() => {
        seedActors(kdb, now);
        const body = [
          `![[${path.join(baseDir, 'release.tar.gz')}]]`,
          `![[${path.join(baseDir, 'installer.dmg')}]]`,
          `![[${path.join(baseDir, 'setup.exe')}]]`,
          `![[${path.join(baseDir, 'sheet.xlsx')}]]`,
          `![[${path.join(baseDir, 'spec.docx')}]]`,
          `![[${path.join(baseDir, 'BRIEF.PDF')}]]`,
          `![[${path.join(baseDir, 'plain.log')}]]`,
        ].join('\n');
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, owner_exposed_at, parent_id, created_at, updated_at, meta)
             VALUES ('I911', 911, 'Binary Variants', ?, 'done', 1, 'agent1', ?, NULL, ?, ?, '{}')`,
          )
          .run(body, now, now, now + 10);
        const insDeliv = kdb.raw.prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
           VALUES ('issue', 'I911', ?, ?, ?, ?, 'embed', 'body:I911', 'agent1', ?, 0, ?, ?, 0)`,
        );
        insDeliv.run(1, path.join(baseDir, 'table-report.pdf'), 'table-report.pdf', 'pdf', now + 15, 'Table PDF', now + 15);
        insDeliv.run(2, path.join(baseDir, 'table-pack.tar.xz'), 'table-pack.tar.xz', 'other', now + 16, 'Table Archive', now + 16);
      });

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir, excludeClosedFromUnread: true });
      try {
        const binaries = queryHumanEmbeddedArtifacts(ctx, { kind: 'binary', nowMs: now + 1_000 });
        assert.deepEqual(
          binaries.map((it) => it.name).sort(),
          ['installer.dmg', 'release.tar.gz', 'setup.exe', 'sheet.xlsx', 'spec.docx', 'table-pack.tar.xz'],
        );
        const pdfs = queryHumanEmbeddedArtifacts(ctx, { kind: 'pdf', nowMs: now + 1_000 });
        assert.deepEqual(
          pdfs.map((it) => it.name).sort(),
          ['BRIEF.PDF', 'table-report.pdf'],
        );
        const txts = queryHumanEmbeddedArtifacts(ctx, { kind: 'txt', nowMs: now + 1_000 });
        assert.deepEqual(txts.map((it) => it.name), ['plain.log']);
      } finally {
        ctx.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies .mp4/.webm/.mov as kind=video across embeds, legacy deliverables rows, and issue artifactTabs while keeping .mkv/.avi as binary', () => {
    assert.equal(mapFormatToArtifactKind('video', 'deliverables/I190/demo.mp4'), 'video');
    assert.equal(mapFormatToArtifactKind('other', 'deliverables/I190/demo.mp4'), 'video');
    assert.equal(mapFormatToArtifactKind('', 'deliverables/I190/demo.WEBM?t=4#chapter'), 'video');
    assert.equal(mapFormatToArtifactKind('mov', 'deliverables/I190/clip.MOV'), 'video');
    assert.equal(mapFormatToArtifactKind('other', 'deliverables/I190/raw.mkv'), 'binary');
    assert.equal(mapFormatToArtifactKind('other', 'deliverables/I190/raw.avi'), 'binary');
    assert.equal(mapFormatToArtifactKind('other', 'deliverables/I190/audio.m4a'), 'binary');

    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-ha-i190-video-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    const baseDir = path.join(dir, 'deliverables', 'I190');
    try {
      kdb.inTransaction(() => {
        seedActors(kdb, now);
        const body = [
          `![[${path.join(baseDir, 'walkthrough.mp4')}|15s Walkthrough]]`,
          `![[${path.join(baseDir, 'capture.webm')}]]`,
          `![[${path.join(baseDir, 'macos-demo.MOV')}]]`,
          `![[${path.join(baseDir, 'uncompressed.mkv')}]]`,
          `![[${path.join(baseDir, 'legacy.avi')}]]`,
        ].join('\n');
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, owner_exposed_at, parent_id, created_at, updated_at, meta)
             VALUES ('I190', 190, 'Video Deliverables', ?, 'doing', 1, 'agent1', ?, NULL, ?, ?, '{}')`,
          )
          .run(body, now, now, now + 10);
        const insDeliv = kdb.raw.prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
           VALUES ('issue', 'I190', ?, ?, ?, ?, 'embed', 'body:I190', 'agent1', ?, 0, ?, ?, 0)`,
        );
        // Legacy row with file_format='other' must still project as kind='video'
        insDeliv.run(1, path.join(baseDir, 'legacy-row.mp4'), 'legacy-row.mp4', 'other', now + 20, 'Legacy Video', now + 20);
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const videos = ro.listHumanEmbeddedArtifacts({ kind: 'video', nowMs: now + 1_000 });
        assert.deepEqual(
          videos.map((it) => it.name).sort(),
          ['capture.webm', 'legacy-row.mp4', 'macos-demo.MOV', 'walkthrough.mp4'],
        );
        for (const v of videos) {
          assert.equal(v.kind, 'video');
          assert.equal(v.format, 'video');
        }
        const wt = videos.find((v) => v.name === 'walkthrough.mp4')!;
        assert.equal(wt.label, '15s Walkthrough');

        const videosUpper = ro.listHumanEmbeddedArtifacts({ kind: 'VIDEO', nowMs: now + 1_000 });
        assert.equal(videosUpper.length, 4);

        const binaries = ro.listHumanEmbeddedArtifacts({ kind: 'binary', nowMs: now + 1_000 });
        assert.deepEqual(
          binaries.map((it) => it.name).sort(),
          ['legacy.avi', 'uncompressed.mkv'],
        );

        const detail = ro.getIssueDetail('I190');
        assert.ok(detail);
        const tabKinds = new Map(detail.artifactTabs.map((t) => [path.basename(t.path ?? ''), t.kind]));
        assert.equal(tabKinds.get('walkthrough.mp4'), 'video');
        assert.equal(tabKinds.get('capture.webm'), 'video');
        assert.equal(tabKinds.get('macos-demo.MOV'), 'video');
        assert.equal(tabKinds.get('uncompressed.mkv'), 'binary');
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Gateway IM adapter issue_say normalization, ImStateStore mapping, and safe degradation', () => {
  it('persists message_id <-> issue_id mappings in ImStateStore across reopen with normalization and channel isolation', () => {
    const dir = trackTmpDir('im-state-');
    const dbPath = path.join(dir, 'gateway-im-state.db');

    const store1 = new ImStateStore(dbPath);
    store1.recordMessageIssue('feishu', 'om_card_100', 'i4365', 1_700_000_000_000);
    store1.recordMessageIssue('slack', 'om_card_100', 'I9001', 1_700_000_000_100);
    assert.equal(store1.getMessageIssue('feishu', 'om_card_100'), 'I4365');
    assert.equal(store1.getMessageIssue('slack', 'om_card_100'), 'I9001');
    assert.equal(store1.getMessageIssue('feishu', 'om_unknown'), null);
    store1.close();

    const store2 = new ImStateStore(dbPath);
    assert.equal(store2.getMessageIssue('feishu', 'om_card_100'), 'I4365');
    assert.equal(store2.getMessageIssue('slack', 'om_card_100'), 'I9001');
    store2.close();
  });

  it('prunes im_message_issue_map independently per channel under alternating multi-channel writes and across restarts', () => {
    const dir = trackTmpDir('im-state-prune-');
    const dbPath = path.join(dir, 'gateway-im-state.db');

    const store1 = new ImStateStore(dbPath);
    for (let i = 1; i <= 300; i += 1) {
      store1.recordMessageIssue('feishu', `om_f_${i}`, `I${1000 + i}`, 1_700_000_000_000 + i, 10);
      store1.recordMessageIssue('slack', `om_s_${i}`, `I${2000 + i}`, 1_700_000_000_000 + i, 10);
    }
    for (let i = 291; i <= 300; i += 1) {
      assert.equal(store1.getMessageIssue('feishu', `om_f_${i}`), `I${1000 + i}`);
      assert.equal(store1.getMessageIssue('slack', `om_s_${i}`), `I${2000 + i}`);
    }
    assert.equal(store1.getMessageIssue('feishu', 'om_f_1'), null);
    assert.equal(store1.getMessageIssue('feishu', 'om_f_290'), null);
    assert.equal(store1.getMessageIssue('slack', 'om_s_1'), null);
    assert.equal(store1.getMessageIssue('slack', 'om_s_290'), null);
    store1.close();

    for (let round = 1; round <= 4; round += 1) {
      const s = new ImStateStore(dbPath);
      const base = 1_700_001_000_000 + round * 100;
      s.recordMessageIssue('feishu', `om_r_${round}_a`, `I${3000 + round}`, base + 1, 4);
      s.recordMessageIssue('feishu', `om_r_${round}_b`, `I${3100 + round}`, base + 2, 4);
      s.close();
    }
    const verifyStore = new ImStateStore(dbPath);
    verifyStore.recordMessageIssue('feishu', 'om_r_final', 'I3999', 1_700_009_000_000, 4);
    assert.equal(verifyStore.getMessageIssue('feishu', 'om_r_final'), 'I3999');
    assert.equal(verifyStore.getMessageIssue('feishu', 'om_r_4_b'), 'I3104');
    assert.equal(verifyStore.getMessageIssue('feishu', 'om_r_4_a'), 'I3004');
    assert.equal(verifyStore.getMessageIssue('feishu', 'om_r_3_b'), 'I3103');
    assert.equal(verifyStore.getMessageIssue('feishu', 'om_r_1_a'), null);
    assert.equal(verifyStore.getMessageIssue('feishu', 'om_r_2_a'), null);
    verifyStore.close();
  });

  it('maps inboundToInboxPost to issue_say when route.issueId is set, user_message otherwise, and clamps future clock skew', () => {
    const issuePost = inboundToInboxPost(
      makeInbound({ receivedAt: Date.now() + 30_000 }),
      { targetActorId: 'agent1', issueId: 'i4365', readUrgency: 'now' },
    );
    assert.equal(issuePost.kind, 'issue_say');
    assert.equal(issuePost.refId, 'I4365');
    assert.equal((issuePost.payload as Record<string, unknown>).issueId, 'I4365');
    assert.ok(typeof issuePost.deliverAt === 'number' && issuePost.deliverAt <= Date.now());

    const chatPost = inboundToInboxPost(
      makeInbound({ externalMessageId: 'om_test_2' }),
      { targetActorId: 'root', issueId: null, readUrgency: 'now' },
    );
    assert.equal(chatPost.kind, 'user_message');
    assert.equal(chatPost.refId, null);
    assert.equal('issueId' in (chatPost.payload as Record<string, unknown>), false);

    const blankIssuePost = inboundToInboxPost(
      makeInbound({ externalMessageId: 'om_test_3' }),
      { targetActorId: 'root', issueId: '   ', readUrgency: 'now' },
    );
    assert.equal(blankIssuePost.kind, 'user_message');
    assert.equal(blankIssuePost.refId, null);
    assert.equal(blankIssuePost.sourceCreatedAt, undefined);

    const withSourceTs = inboundToInboxPost(
      makeInbound({ externalMessageId: 'om_test_4', sourceCreatedAt: 1_750_000_000_018 }),
      { targetActorId: 'agent1', issueId: 'I4365', readUrgency: 'now' },
    );
    assert.equal(withSourceTs.sourceCreatedAt, 1_750_000_000_018);
  });

  it('routes valid routeHint.issueId to issue_say + resolves owner_requests, keeps plain chat as user_message, and degrades missing issueId safely', async () => {
    const dir = trackTmpDir('im-registry-e2e-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
    await kernel.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bridge = new UnixKernelBridge(sockPath);
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    const registry = new ImAdapterRegistry({ sink: (post) => bridge.postInbox(post), store: roStore });

    try {
      await kc.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master' } });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I4365', num: 4365, title: 'Gateway IM issue_say route', body: 'Verify owner_requests resolution', assigneeId: 'agent1', priority: 1 },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I4365', needsReply: true, payload: { text: 'Q1: 是否批准上线？' } },
      });
      assert.equal(roStore.listIssueOwnerRequests('I4365', { openOnly: true }).length, 1);

      const issueRes = await registry.dispatchInbound(
        makeInbound({
          externalMessageId: 'om_reg_1',
          text: '批准上线',
          routeHint: { targetActorId: 'agent1', issueId: 'I4365', readUrgency: 'now' },
        }),
      );
      const issueRow = db.raw.prepare(`SELECT kind, ref_id, sender_id FROM inbox WHERE seq = ?`).get(issueRes.inboxSeq) as { kind: string; ref_id: string | null; sender_id: string };
      assert.equal(issueRow.kind, 'issue_say');
      assert.equal(issueRow.ref_id, 'I4365');
      assert.equal(issueRow.sender_id, 'im:feishu:ou_owner');
      assert.equal(roStore.listIssueOwnerRequests('I4365', { openOnly: true }).length, 0);
      assert.equal(roStore.getIssueById('I4365')?.owner_signal, 'quiet');

      const chatRes = await registry.dispatchInbound(
        makeInbound({ externalMessageId: 'om_reg_2', text: '普通主聊消息', routeHint: { targetActorId: 'root', readUrgency: 'now' } }),
      );
      const chatRow = db.raw.prepare(`SELECT kind, ref_id FROM inbox WHERE seq = ?`).get(chatRes.inboxSeq) as { kind: string; ref_id: string | null };
      assert.equal(chatRow.kind, 'user_message');
      assert.equal(chatRow.ref_id, null);

      const missingRes = await registry.dispatchInbound(
        makeInbound({ externalMessageId: 'om_reg_3', text: '回复已不存在工单', routeHint: { targetActorId: 'root', issueId: 'I99999', readUrgency: 'now' } }),
      );
      const missingRow = db.raw.prepare(`SELECT kind, ref_id FROM inbox WHERE seq = ?`).get(missingRes.inboxSeq) as { kind: string; ref_id: string | null };
      assert.equal(missingRow.kind, 'user_message');
      assert.equal(missingRow.ref_id, null);

      await kc.request({ op: 'actor.upsert', actor: { id: 'worker-race', kind: 'worker', name: 'Race Worker', parentId: 'agent1', status: 'exited' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I4365', needsReply: true, payload: { text: 'Q2: worker 瞬时退出场景确认？' } },
      });
      assert.equal(roStore.listIssueOwnerRequests('I4365', { openOnly: true }).length, 1);

      const raceRes = await registry.dispatchInbound(
        makeInbound({
          externalMessageId: 'om_reg_race_exited',
          text: '同意，主控兜底接手',
          routeHint: { targetActorId: 'worker-race', issueId: 'I4365', readUrgency: 'now', fallbackTargetActorId: 'root', ccTargetActorId: 'root' },
        }),
      );
      const raceRow = db.raw.prepare(`SELECT kind, ref_id, target_actor_id FROM inbox WHERE seq = ?`).get(raceRes.inboxSeq) as { kind: string; ref_id: string | null; target_actor_id: string };
      assert.equal(raceRow.kind, 'issue_say');
      assert.equal(raceRow.ref_id, 'I4365');
      assert.equal(raceRow.target_actor_id, 'agent1');
      assert.equal(roStore.listIssueOwnerRequests('I4365', { openOnly: true }).length, 0);
      assert.equal(db.raw.prepare(`SELECT seq FROM inbox WHERE dedup_key = 'im:feishu:om_reg_race_exited:cc'`).get(), undefined);

      await kc.request({ op: 'actor.upsert', actor: { id: 'worker-live-gw', kind: 'worker', name: 'Live Worker', parentId: 'agent1', status: 'idle' } });
      const liveWorkerRes = await registry.dispatchInbound(
        makeInbound({
          externalMessageId: 'om_reg_live_worker',
          text: '给活跃 worker 的回复',
          routeHint: { targetActorId: 'worker-live-gw', issueId: 'I4365', readUrgency: 'now', fallbackTargetActorId: 'root', ccTargetActorId: 'root' },
        }),
      );
      const livePrimaryRow = db.raw.prepare(`SELECT kind, ref_id, target_actor_id FROM inbox WHERE seq = ?`).get(liveWorkerRes.inboxSeq) as { kind: string; ref_id: string | null; target_actor_id: string };
      assert.equal(livePrimaryRow.kind, 'issue_say');
      assert.equal(livePrimaryRow.ref_id, 'I4365');
      assert.equal(livePrimaryRow.target_actor_id, 'worker-live-gw');

      const liveCcRow = db.raw
        .prepare(`SELECT kind, ref_id, target_actor_id, read_urgency, payload FROM inbox WHERE dedup_key = ?`)
        .get('im:feishu:om_reg_live_worker:cc') as { kind: string; ref_id: string | null; target_actor_id: string; read_urgency: string; payload: string } | undefined;
      assert.ok(liveCcRow, 'Master (agent1) must receive silent CC copy on worker-targeted issue_say');
      assert.equal(liveCcRow.kind, 'issue_say');
      assert.equal(liveCcRow.ref_id, 'I4365');
      assert.equal(liveCcRow.target_actor_id, 'agent1');
      assert.equal(liveCcRow.read_urgency, 'next');
      assert.equal(JSON.parse(liveCcRow.payload).cc, true);
      assert.equal(JSON.parse(liveCcRow.payload).routedTo, 'worker-live-gw');
    } finally {
      roStore.close();
      await kc.close();
      await kernel.close();
      db.close();
    }
  });

  it('R72 #3: delayed IM reply with reliable sourceCreatedAt resolves Q1 without clearing newer Q2, while preserving legacy behavior without sourceCreatedAt', async () => {
    const dir = trackTmpDir('im-r72-p3-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
    await kernel.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bridge = new UnixKernelBridge(sockPath);
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    const registry = new ImAdapterRegistry({ sink: (post) => bridge.postInbox(post), store: roStore });

    try {
      await kc.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master' } });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I4349', num: 4349, title: 'R72 #3 delayed reply test', body: 'test', assigneeId: 'agent1', priority: 1 },
      });

      // Q1 created at T0
      const q1Res = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I4349', needsReply: true, payload: { text: 'Q1: 可以按第一版吗？' } },
      });
      const q1CreatedAt = Number(
        (db.raw.prepare(`SELECT created_at FROM owner_requests WHERE inbox_seq = ?`).get(q1Res.inboxSeq) as { created_at: number }).created_at,
      );

      // Ensure Q2 is created strictly later than replyTimestamp (T0 + 18ms < T0 + 53ms)
      await new Promise((r) => setTimeout(r, 60));
      const q2Res = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I4349', needsReply: true, payload: { text: 'Q2: 补充确认回滚方案？' } },
      });
      const q2CreatedAt = Number(
        (db.raw.prepare(`SELECT created_at FROM owner_requests WHERE inbox_seq = ?`).get(q2Res.inboxSeq) as { created_at: number }).created_at,
      );
      assert.ok(q2CreatedAt > q1CreatedAt + 20, 'Q2 must be created strictly after Q1');

      const replySourceCreatedAt = q1CreatedAt + 18;
      assert.ok(replySourceCreatedAt < q2CreatedAt);

      // Delayed IM reply authored at T0 + 18ms arrives AFTER Q2 was created
      const delayedReply = await registry.dispatchInbound(
        makeInbound({
          externalMessageId: 'om_r72_p3_delayed',
          text: 'Q1 好',
          receivedAt: replySourceCreatedAt,
          sourceCreatedAt: replySourceCreatedAt,
          routeHint: { targetActorId: 'agent1', issueId: 'I4349', readUrgency: 'now' },
        }),
      );

      const q1Row = db.raw
        .prepare(`SELECT resolved_at, resolved_reason, resolved_source_seq FROM owner_requests WHERE inbox_seq = ?`)
        .get(q1Res.inboxSeq) as { resolved_at: number | null; resolved_reason: string | null; resolved_source_seq: number | null };
      const q2Row = db.raw
        .prepare(`SELECT resolved_at, resolved_reason, resolved_source_seq FROM owner_requests WHERE inbox_seq = ?`)
        .get(q2Res.inboxSeq) as { resolved_at: number | null; resolved_reason: string | null; resolved_source_seq: number | null };
      const issueRow = db.raw
        .prepare(`SELECT owner_signal FROM issues WHERE id = 'I4349'`)
        .get() as { owner_signal: string | null };

      assert.equal(q1Row.resolved_reason, 'answered', 'Q1 existed before reply and must be answered');
      assert.equal(q1Row.resolved_source_seq, delayedReply.inboxSeq);
      assert.equal(q2Row.resolved_at, null, 'Q2 was created AFTER reply sourceCreatedAt and must remain open');
      assert.equal(q2Row.resolved_reason, null);
      assert.equal(issueRow.owner_signal, 'needs_decision', 'issue signal must remain needs_decision while Q2 is open');

      // Control: reply WITHOUT sourceCreatedAt preserves legacy behavior and clears remaining open Q2
      await registry.dispatchInbound(
        makeInbound({
          externalMessageId: 'om_r72_p3_no_ts',
          text: 'Q2 也确认了',
          routeHint: { targetActorId: 'agent1', issueId: 'I4349', readUrgency: 'now' },
        }),
      );
      assert.equal(roStore.listIssueOwnerRequests('I4349', { openOnly: true }).length, 0);
      const issueAfter = db.raw
        .prepare(`SELECT owner_signal FROM issues WHERE id = 'I4349'`)
        .get() as { owner_signal: string | null };
      assert.equal(issueAfter.owner_signal, 'quiet');
    } finally {
      roStore.close();
      await kc.close();
      await kernel.close();
      db.close();
    }
  });
});
