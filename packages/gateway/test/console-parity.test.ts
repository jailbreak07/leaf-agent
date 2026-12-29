import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  indexIssueInTx,
  openKernelDb,
  rebuildAllSearchIndexesInTx,
  type KernelDb,
} from '../../kernel/src/index.ts';
import { UnixKernelBridge } from '../src/kernel-bridge.ts';
import { GatewayServer, startGateway } from '../src/server.ts';
import { waitFor } from './helpers/async.ts';
import { fetchJson } from './helpers/http.ts';

describe('Console/Gateway contract parity (4 cutover regressions + full API audit)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let workRoot: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gw: GatewayServer;
  let baseUrl: string;

  const OLD_TS = 1790000000000;
  const RECENT_TS = Date.now() - 120_000;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-console-parity-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');
    workRoot = path.join(tmpDir, 'LeafAgent', 'projects');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(path.join(workRoot, '商业模式', 'newbiz', 'api-sourcing-2026-12-06'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(workRoot, '商业模式', 'newbiz', 'api-sourcing-2026-12-06', 'apify-store-scan.md'),
      '# Apify Store Scan\n\nFound 2,621 tools.',
      'utf8',
    );
    fs.writeFileSync(
      path.join(
        workRoot,
        '商业模式',
        'newbiz',
        'api-sourcing-2026-12-06',
        'atlassian-marketplace-scan.md',
      ),
      '# Atlassian Marketplace Scan\n\nVerified payout rules.',
      'utf8',
    );
    fs.writeFileSync(
      path.join(workRoot, '商业模式', 'newbiz', 'report.html'),
      '<!doctype html><html><head><title>Report</title></head><body><h1>Hello</h1></body></html>',
      'utf8',
    );

    kernelDb = openKernelDb(dbPath);
    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernelServer.start();

    // Seed migrated F3 actors mimicking production state-postmortem.db
    const insActor = kernelDb.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insActor.run('agent1', 'root', 'Master', null, null, 'idle', 'agy-cli/gemini-4-neon', workRoot, -1, 1000, RECENT_TS);
    insActor.run('agent203', 'worker', 'old-umbrella', 'agent1', 'agent203', 'exited', null, null, -1, 0, OLD_TS);
    insActor.run('agent205', 'worker', 'example-console', 'agent203', 'agent205', 'running', 'agy-cli/gemini-4-neon', workRoot, -1, 500, RECENT_TS);
    insActor.run('agent206', 'worker', '平台', 'agent1', 'agent206', 'idle', 'agy-cli/gemini-4-neon', workRoot, -1, 300, RECENT_TS);
    insActor.run('agent201', 'worker', '商业模式', 'agent1', 'agent201', 'idle', 'agy-cli/gemini-4-neon', workRoot, -1, 200, RECENT_TS);
    insActor.run('agent202', 'worker', 'exam-banks', 'agent201', 'agent202', 'held', 'devin/swe-2-1', workRoot, -1, 100, RECENT_TS);
    insActor.run('agent999001', 'worker', 'archived-with-issue', 'agent1', 'agent999001', 'exited', null, null, -1, 0, OLD_TS);
    insActor.run('agent999002', 'worker', 'archived-empty', 'agent1', 'agent999002', 'exited', null, null, -1, 0, OLD_TS);
    insActor.run('agent210', 'worker', 'agent210', 'agent205', 'agent205', 'running', 'agy-cli/gemini-4-neon', workRoot, -1, 50, RECENT_TS);
    insActor.run('agent207', 'worker', 'agent207', 'agent205', 'agent205', 'exited', 'codex/gpt-6.2-sol', workRoot, -1, 0, OLD_TS);
    insActor.run('agent-killed-1', 'worker', 'rewrite-parity-audit', 'agent1', null, 'killed', 'agy-cli/gemini-4-neon', workRoot, -1, 0, RECENT_TS);
    insActor.run('task-watch-1', 'worker', 'agy-quarantine-watch', 'agent206', null, 'running', null, workRoot, -1, 0, RECENT_TS);

    // Seed historical messages_meta (first activity timestamps + historical conversation + harness noise)
    const insMsg = kernelDb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
       VALUES (?, ?, NULL, ?, ?, ?, NULL, 10, 0, ?, ?)`,
    );
    insMsg.run('input100', 'agent205', 'user', 'input', 'stale: tool1 (tool2)', OLD_TS, JSON.stringify({ content: 'stale: tool1 (tool2)' }));
    insMsg.run('input101', 'agent1', 'user', 'input', 'context: 84.7k tokens', OLD_TS + 1000, JSON.stringify({ content: 'context: 84.7k tokens' }));
    insMsg.run('input102', 'agent1', 'user', 'input', '帮我看下 Apify 和 Atlassian', OLD_TS + 2000, JSON.stringify({ content: '帮我看下 Apify 和 Atlassian' }));
    insMsg.run('message103', 'agent1', 'assistant', 'message', '已整理好两路调研报告', OLD_TS + 3000, JSON.stringify({ content: '已整理好两路调研报告', to: 'user', kind: 'report' }));
    insMsg.run('input104', 'agent201', 'user', 'input', '商业模式线继续跟进', OLD_TS + 4000, JSON.stringify({ content: '商业模式线继续跟进' }));

    // Seed migrated Issue with meta.note and 2 deliverable links (cross-host mac:~/... paths)
    const insIssue = kernelDb.raw.prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    );
    insIssue.run(
      'I3471',
      3471,
      '新变现双赛道：确认 Apify 与 Atlassian 大陆个人收款门禁',
      [
        '两路官方公开接口已实测筛出 4 个明确的高毛利产品空白。',
        '详见 [[mac:~/LeafAgent/projects/商业模式/newbiz/api-sourcing-2026-12-06/apify-store-scan.md]] 与 [[mac:~/LeafAgent/projects/商业模式/newbiz/api-sourcing-2026-12-06/atlassian-marketplace-scan.md]]。',
        '可视化报告：![[mac:~/LeafAgent/projects/商业模式/newbiz/report.html]]',
      ].join('\n\n'),
      'todo',
      1,
      'agent201',
      OLD_TS + 5000,
      RECENT_TS,
      JSON.stringify({
        note: 'note3147364',
        createdBy: 'agent201',
        updatedBy: 'agent201',
        stateAt: OLD_TS + 6000,
        stateSeq: 33708807,
        minutes: 10,
        need: 'do',
        stage: 'todo',
        priorityFloor: { by: 'agent201', level: 20 },
      }),
    );
    const insDeliv = kernelDb.raw.prepare(
      `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    );
    insDeliv.run(
      'issue',
      'I3471',
      0,
      'mac:~/LeafAgent/projects/商业模式/newbiz/api-sourcing-2026-12-06/apify-store-scan.md',
      'apify-store-scan.md',
      'md',
      'link',
      'note3147364',
      'agent201',
      RECENT_TS,
      0,
      '新变现双赛道：确认 Apify 与 Atlassian 大陆个人收款门禁',
      RECENT_TS,
    );
    insDeliv.run(
      'issue',
      'I3471',
      1,
      'mac:~/LeafAgent/projects/商业模式/newbiz/api-sourcing-2026-12-06/atlassian-marketplace-scan.md',
      'atlassian-marketplace-scan.md',
      'md',
      'link',
      'note3147364',
      'agent201',
      RECENT_TS,
      0,
      '新变现双赛道：确认 Apify 与 Atlassian 大陆个人收款门禁',
      RECENT_TS,
    );
    insDeliv.run(
      'issue',
      'I3471',
      2,
      'mac:~/LeafAgent/projects/商业模式/newbiz/report.html',
      'report.html',
      'html',
      'embed',
      'note3147364',
      'agent201',
      RECENT_TS,
      0,
      '新变现双赛道：确认 Apify 与 Atlassian 大陆个人收款门禁',
      RECENT_TS,
    );
    insIssue.run(
      'I3472',
      3472,
      '旧项目遗留工单',
      'body text',
      'todo',
      2,
      'agent999001',
      OLD_TS,
      OLD_TS,
      '{}',
    );

    // Seed pinned memory note & internal harness inbox noise (wait.satisfied) + real user-facing reply
    kernelDb.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES ('note2906657', 'agent206', 'system', 'note', '【共同】每个 agent 都要做到的', ?, ?)`,
      )
      .run(
        RECENT_TS,
        JSON.stringify({
          systemPin: true,
          scope: 'global',
          topic: '【共同】每个 agent 都要做到的',
          content: 'Owner 是唯一的用户。',
          sources: ['input102'],
          pinnedBy: 'agent206',
          pinnedAt: OLD_TS,
        }),
      );

    kernelDb.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES ('agent206', 'harness', 'wait.satisfied', 'wait-1', '{"waitId":"wait-1"}', 'now', 0, NULL, ?)`,
      )
      .run(RECENT_TS);
    rebuildAllSearchIndexesInTx(kernelDb.raw);

    gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      workFileRoots: [workRoot],
      requireAuth: false,
      ssePollMs: 25,
    });
    const addr = await gw.start();
    baseUrl = addr.url;
  });

  after(async () => {
    await gw.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Regression #1: Auth/login returns key + token + persistent Set-Cookie, and surfaces no_passphrase when unset', async () => {
    // 1a. Configured passphrase
    const secured = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      authPassphrase: 'correct-horse-passphrase',
      requireAuth: true,
    });
    const addr = await secured.start();
    try {
      const bad = await fetchJson(`${addr.url}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'wrong' }),
      });
      assert.equal(bad.status, 401);
      assert.equal(bad.body.code, 'signin');

      const ok = await fetchJson(`${addr.url}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'correct-horse-passphrase' }),
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.ok, true);
      assert.equal(typeof ok.body.key, 'string');
      assert.ok((ok.body.key as string).length > 10);
      const setCookie = ok.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /leaf_session=/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /Max-Age=2592000/i);

      const sessCheck = await fetchJson(`${addr.url}/api/session`, {
        headers: { 'x-session-key': ok.body.key as string },
      });
      assert.equal(sessCheck.status, 200);
      assert.equal(sessCheck.body.signedIn, true);
    } finally {
      await secured.close();
    }

    // 1b. requireAuth=true with no passphrase -> 403 code='signin', kind='no_passphrase'
    const noPass = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      authPassphrase: null,
      editorToken: null,
      requireAuth: true,
    });
    const addr2 = await noPass.start();
    try {
      const res = await fetchJson(`${addr2.url}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'anything' }),
      });
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'signin');
      assert.equal(res.body.kind, 'no_passphrase');
    } finally {
      await noPass.close();
    }
  });

  it('Regression #2: Unified historical + live conversation feed, strict history pagination, and flicker-free SSE', async () => {
    // Even with 0 conversation rows in inbox, migrated historical messages_meta populate /api/feed
    const feedRes = await fetchJson(`${baseUrl}/api/feed`);
    assert.equal(feedRes.status, 200);
    assert.equal(typeof feedRes.body.at, 'number');
    const initialFeed = feedRes.body.feed as Array<{
      kind: string;
      ref: string;
      seq: number;
      text: string;
    }>;
    assert.equal(initialFeed.length, 2, 'Should include 2 root historical messages and filter out non-root/stale:/context: noise');
    assert.deepEqual(
      initialFeed.map((f) => f.ref),
      ['input102', 'message103'],
    );
    assert.equal(initialFeed[0].kind, 'user');
    assert.equal(initialFeed[1].kind, 'report');

    // Post new live message via POST /api/say -> /api/feed?after and /api/feed agree on exact ref & seq
    const afterSeq = feedRes.body.at as number;
    const sayRes = await fetchJson(`${baseUrl}/api/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '切流后新消息' }),
    });
    assert.equal(sayRes.status, 200);

    const deltaRes = await fetchJson(`${baseUrl}/api/feed?after=${afterSeq}`);
    assert.equal(deltaRes.status, 200);
    const delta = deltaRes.body as {
      at: number;
      feed: Array<{ ref: string; seq: number; kind: string; text: string }>;
    };
    assert.equal(delta.feed.length, 1);
    assert.equal(delta.feed[0].text, '切流后新消息');

    const feedAfterRes = await fetchJson(`${baseUrl}/api/feed`);
    const feedAfter = feedAfterRes.body.feed as Array<{ ref: string; seq: number }>;
    assert.equal(feedAfter.length, 3);
    assert.equal(feedAfter[2].ref, delta.feed[0].ref);
    assert.equal(feedAfter[2].seq, delta.feed[0].seq);

    // Paginate backward across the live inbox -> historical messages_meta seam
    const page1 = await fetchJson(`${baseUrl}/api/feed?before=${feedAfter[2].seq}&limit=1`);
    assert.equal(page1.status, 200);
    assert.equal('at' in page1.body, false, 'History page must omit `at`');
    assert.equal(page1.body.more, true);
    const p1Feed = page1.body.feed as Array<{ seq: number; kind: string; ref: string }>;
    assert.equal(p1Feed.length, 1);
    assert.ok(p1Feed[0].seq < feedAfter[2].seq);
    assert.deepEqual(
      p1Feed.map((x) => x.ref),
      ['message103'],
    );
  });

  it('Regression #3: Deliverable lookup, 1-based issue files, /api/record/:note with actor `from`, and cross-host path resolution', async () => {
    const issueRes = await fetchJson(`${baseUrl}/api/issues/I3471`);
    assert.equal(issueRes.status, 200);
    const i3471 = issueRes.body;
    assert.equal(i3471.note, 'note3147364');
    assert.equal(i3471.need, 'do');
    assert.equal(i3471.minutes, 10);
    assert.equal(i3471.createdBy, 'agent201');
    const files = i3471.files as Array<{ n: number; name: string; deliverable: { path: string; v: number } }>;
    assert.equal(files.length, 3);
    assert.deepEqual(
      files.map((f) => [f.n, f.name]),
      [
        [1, 'apify-store-scan.md'],
        [2, 'atlassian-marketplace-scan.md'],
        [3, 'report.html'],
      ],
    );

    // Cross-host canonical deliverable lookup resolves origin & content via /api/deliverables/:path/:v
    const delivRes = await fetchJson(
      `${baseUrl}/api/deliverables/${encodeURIComponent(files[0].deliverable.path)}/1`,
    );
    assert.equal(delivRes.status, 200);
    assert.equal((delivRes.body.origin as { message: string }).message, 'note3147364');
    assert.match(String(delivRes.body.text), /Found 2,621 tools/);

    // /api/record/note3147364 must return 200 with actor string `from`, never 404 or numeric `from: 0`
    const recRes = await fetchJson(`${baseUrl}/api/record/note3147364`);
    assert.equal(recRes.status, 200);
    assert.equal(recRes.body.name, 'note3147364');
    assert.equal(recRes.body.from, 'agent1');
    assert.equal(recRes.body.start, 0);
    assert.equal((recRes.body.files as unknown[]).length, 3);

    // Retired GET /api/files/:message/:index returns 404
    const f1 = await fetchJson(`${baseUrl}/api/files/note3147364/1`);
    assert.equal(f1.status, 404);
    const f0 = await fetchJson(`${baseUrl}/api/files/note3147364/0`);
    assert.equal(f0.status, 404);
  });


  it('Extra Console API parity: /api/agents/:id/rounds, /api/memory, /api/search, and F3Reader reparenting', async () => {
    // 1. /api/agents/:id/rounds includes status and seq
    const roundsRes = await fetchJson(`${baseUrl}/api/agents/agent205/rounds?limit=5`);
    assert.equal(roundsRes.status, 200);
    assert.equal(roundsRes.body.status, 'running');
    assert.equal(typeof roundsRes.body.seq, 'number');

    // 4. /api/memory and Slice 4 dead routes -> return 404
    const mem = await fetchJson(`${baseUrl}/api/memory`);
    assert.equal(mem.status, 404);
    for (const [verb, deadPath] of [
      ['GET', '/api/targets'],
      ['GET', '/api/replies'],
      ['GET', '/api/replies/unseen'],
      ['POST', '/api/replies/inbox:1/seen'],
      ['GET', '/api/debug/memory'],
      ['GET', '/api/feed/stream'],
    ] as const) {
      const deadRes = await fetchJson(`${baseUrl}${deadPath}`, {
        method: verb,
        ...(verb === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
      });
      assert.equal(deadRes.status, 404, `Expected 404 on deleted route ${verb} ${deadPath}`);
    }

    // 5. /api/search includes legacy name/at/from
    const searchRes = await fetchJson(`${baseUrl}/api/search?q=Apify`);
    assert.equal(searchRes.status, 200);
    const hit = (searchRes.body.hits as Array<Record<string, unknown>>)[0];
    assert.equal(hit.name, 'I3471');
    assert.equal(hit.from, 'agent1');
    assert.equal(typeof hit.at, 'number');
  });

  it('retired /api/overview, /api/overview/refresh, and /api/overview/shutdown all return 404', async () => {
    const ovEmpty = await fetchJson(`${baseUrl}/api/overview`);
    assert.equal(ovEmpty.status, 404);
    assert.equal(ovEmpty.body.code, 'NOT_FOUND');

    const refRes = await fetchJson(`${baseUrl}/api/overview/refresh`, { method: 'POST' });
    assert.equal(refRes.status, 404);
    assert.equal(refRes.body.code, 'NOT_FOUND');

    const shutRes = await fetchJson(`${baseUrl}/api/overview/shutdown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ at: RECENT_TS + 500 }),
    });
    assert.equal(shutRes.status, 404);
    assert.equal(shutRes.body.code, 'NOT_FOUND');
  });


  it('Gate 4 Soak Parity: /api/deliverables/:path/:v origin/target/assets, /api/memory WireMemoryNote, /api/issues/:id files/history/meta + A12, and /api/search next/truncated', async () => {
    // Seed a project actor + deliverable + issue + memory + searchable rows
    const delivFile = path.join(workRoot, 'gate4-soak-report.md');
    fs.writeFileSync(delivFile, '# Gate 4 Soak Report\n\nDetailed soak metrics.\n', 'utf8');

    kernelDb.raw
      .prepare(
        `INSERT OR REPLACE INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?)`,
      )
      .run('proj-soak', 'worker', 'SoakProject', 'agent1', 'proj-soak', 'idle', 'gpt-5', RECENT_TS + 5000);

    kernelDb.raw
      .prepare(
        `INSERT OR REPLACE INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, NULL, ?, ?, ?, NULL, 0, 0, ?, ?)`,
      )
      .run(
        'message99001',
        'proj-soak',
        'assistant',
        'message',
        `Gate 4 report ready: [[${delivFile}]]`,
        RECENT_TS + 5001,
        JSON.stringify({
          to: 'user',
          kind: 'report',
          content: `Gate 4 report ready: [[${delivFile}]]`,
        }),
      );
    kernelDb.raw
      .prepare(
        `INSERT OR REPLACE INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
         VALUES ('hist', 'message99001', 0, ?, 'gate4-soak-report.md', 'md', 'link', 'message99001', 'proj-soak', ?, 1, 'Gate 4 Soak Report', ?, 0)`,
      )
      .run(delivFile, RECENT_TS + 5001, RECENT_TS + 5001);

    // 1. GET /api/deliverables/:path/:v -> origin, target, assets
    const delivRes = await fetchJson(
      `${baseUrl}/api/deliverables/${encodeURIComponent(delivFile)}/1`,
    );
    assert.equal(delivRes.status, 200);
    assert.equal(typeof delivRes.body.target, 'string');
    assert.ok((delivRes.body.target as string).length > 0);
    assert.deepEqual(delivRes.body.assets, { state: 'none', names: [] });
    const origin = delivRes.body.origin as { message: string; agent: string; project?: string };
    assert.ok(origin && typeof origin === 'object');
    assert.equal(origin.message, 'message99001');
    assert.equal(origin.agent, 'proj-soak');
    assert.equal(origin.project, 'proj-soak');

    // 2. GET /api/memory retired in -> returns 404
    const memRes = await fetchJson(`${baseUrl}/api/memory`);
    assert.equal(memRes.status, 404);

    // 3. GET /api/issues/:id -> files[*].{hash,size,target}, legacy WireIssueEvent history, titles, revisitAt, postponeCount, notes, and Contract A12 sources: []
    const issueMeta = {
      note: 'note99010',
      stage: 'todo',
      need: 'approve',
      minutes: 5,
      titles: ['Gate 4 Issue Title v1', 'Gate 4 Issue Title v2'],
      revisitAt: { at: RECENT_TS + 86_400_000, reason: 'Re-check after 24h soak' },
      postponeCount: 2,
      progress: {
        phase: 'doing',
        text: 'Gate 4 soak active',
        by: 'proj-soak',
        at: RECENT_TS + 5011,
      },
      notes: [{ note: 'note99011', at: RECENT_TS + 5010, by: 'proj-soak', text: 'Soak note' }],
      sources: ['input-should-never-leak'],
      history: [
        {
          type: 'created',
          at: RECENT_TS + 5006,
          by: 'proj-soak',
          created_by: 'root', ownerSignal: 'needs_decision',
          project: 'proj-soak',
          stage: 'todo',
          title: 'Gate 4 Issue Title v1',
          no: 9901,
          note: 'note99010',
          sources: ['input-must-be-stripped'],
        },
      ],
    };
    kernelDb.raw
      .prepare(
        `INSERT OR REPLACE INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        'I9901',
        9901,
        'Gate 4 Issue Title v2',
        `Please review [[${delivFile}]] for Gate 4 soak.`,
        'todo',
        1,
        'proj-soak',
        RECENT_TS + 5006,
        RECENT_TS + 5010,
        JSON.stringify(issueMeta),
      );
    kernelDb.raw
      .prepare(
        `INSERT OR REPLACE INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'I9903',
        9903,
        'Gate 4 Child Issue A',
        'Child A body',
        'todo',
        1,
        'proj-soak',
        'I9901',
        RECENT_TS + 5007,
        RECENT_TS + 5007,
        JSON.stringify({}),
      );
    kernelDb.raw
      .prepare(
        `INSERT OR REPLACE INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'I9904',
        9904,
        'Gate 4 Child Issue B',
        'Child B body',
        'done',
        2,
        'proj-soak',
        'I9901',
        RECENT_TS + 5008,
        RECENT_TS + 5008,
        JSON.stringify({}),
      );

    const issueRes = await fetchJson(`${baseUrl}/api/issues/I9901`);
    assert.equal(issueRes.status, 200);
    // Contract A12: sources must strictly be []
    assert.deepEqual(issueRes.body.sources, []);
    assert.deepEqual((issueRes.body.issue as Record<string, unknown>).sources, []);
    assert.deepEqual(issueRes.body.children, ['I9903', 'I9904']);
    assert.deepEqual(issueRes.body.progress, { ...issueMeta.progress, sources: [] });
    assert.deepEqual(issueRes.body.titles, ['Gate 4 Issue Title v1', 'Gate 4 Issue Title v2']);
    assert.deepEqual(issueRes.body.revisitAt, issueMeta.revisitAt);
    assert.equal(issueRes.body.postponeCount, 2);
    assert.equal((issueRes.body.notes as unknown[]).length, 1);

    const issueFiles = issueRes.body.files as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(issueFiles) && issueFiles.length === 1);
    assert.equal(typeof issueFiles[0].target, 'string');
    assert.equal((issueFiles[0].hash as string)?.length, 64);
    assert.ok(typeof issueFiles[0].size === 'number' && (issueFiles[0].size as number) > 10);
    assert.equal(
      (issueFiles[0].deliverable as { path: string; v: number }).path,
      issueFiles[0].target,
    );

    const issueHistory = issueRes.body.history as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(issueHistory) && issueHistory.length >= 1);
    assert.equal(issueHistory[0].type, 'created');
    assert.equal(issueHistory[0].by, 'proj-soak');
    assert.equal(issueHistory[0].at, RECENT_TS + 5006);
    assert.deepEqual(issueHistory[0].sources, [], 'Contract A12: history sources must be []');

    // Also verify synthesized history + default titles/postponeCount/notes + omitted revisitAt on an issue without meta.history
    const ins9902 = kernelDb.raw
      .prepare(
        `INSERT OR REPLACE INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        'I9902',
        9902,
        'Gate 4 Synthesized History Issue',
        'No meta history here.',
        'todo',
        2,
        'proj-soak',
        RECENT_TS + 5020,
        RECENT_TS + 5020,
        JSON.stringify({}),
      );
    indexIssueInTx(kernelDb.raw, {
      rowid: Number(ins9902.lastInsertRowid),
      id: 'I9902',
      title: 'Gate 4 Synthesized History Issue',
      body: 'No meta history here.',
    });
    const issueSynthRes = await fetchJson(`${baseUrl}/api/issues/I9902`);
    assert.equal(issueSynthRes.status, 200);
    assert.deepEqual(issueSynthRes.body.titles, ['Gate 4 Synthesized History Issue']);
    assert.equal(issueSynthRes.body.postponeCount, 0);
    assert.deepEqual(issueSynthRes.body.notes, []);
    assert.deepEqual(issueSynthRes.body.children, []);
    assert.equal('revisitAt' in issueSynthRes.body, false);
    assert.equal('progress' in issueSynthRes.body, false);
    const synthHistory = issueSynthRes.body.history as Array<Record<string, unknown>>;
    assert.equal(synthHistory.length, 1);
    assert.equal(synthHistory[0].type, 'created');
    assert.equal(synthHistory[0].no, 9902);
    assert.deepEqual(synthHistory[0].sources, []);

    // 4. GET /api/search -> next and truncated
    const searchTrunc = await fetchJson(`${baseUrl}/api/search?q=Gate&limit=1`);
    assert.equal(searchTrunc.status, 200);
    assert.equal(searchTrunc.body.truncated, true);
    assert.equal(typeof searchTrunc.body.next, 'string');
    assert.ok((searchTrunc.body.next as string).startsWith('f1t'));
    assert.equal((searchTrunc.body.hits as unknown[]).length, 1);

    const searchExact = await fetchJson(`${baseUrl}/api/search?q=Synthesized&limit=20`);
    assert.equal(searchExact.status, 200);
    assert.equal(searchExact.body.truncated, false);
    assert.equal(searchExact.body.next, null);
    assert.ok((searchExact.body.hits as unknown[]).length >= 1);

    const searchEmpty = await fetchJson(`${baseUrl}/api/search?q=`);
    assert.equal(searchEmpty.status, 200);
    assert.deepEqual(searchEmpty.body, { hits: [], next: null, truncated: false });
  });
});

describe('retired /api/memory* HTTP routes return 404 while kernel memory RPC remains compatible', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d1-memory-retired-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    kernelDb = openKernelDb(dbPath);
    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernelServer.start();
    kc = new KernelClient(socketPath);
    await kc.connect();

    gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      workFileRoots: [tmpDir],
    });
    await gw.start();
    baseUrl = gw.address().url;
  });

  after(async () => {
    await gw?.close();
    await kc?.close();
    await kernelServer?.close();
    kernelDb?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns 404 for GET /api/memory, POST /api/memory/:note/drop, and PUT /api/memory/:note', async () => {
    const getRes = await fetchJson(`${baseUrl}/api/memory`);
    assert.equal(getRes.status, 404);

    const dropRes = await fetchJson(`${baseUrl}/api/memory/mem-d1-gw-1/drop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(dropRes.status, 404);

    const putRes = await fetchJson(`${baseUrl}/api/memory/mem-d1-gw-1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'x', body: 'y' }),
    });
    assert.equal(putRes.status, 404);
  });

  it('manages pinned memory notes via kernel note.create and note.unpin RPCs', async () => {
    const created = await kc.request<{ id: string; systemPin?: boolean; scope?: string; seq: number }>({
      op: 'note.create',
      note: {
        id: 'note-d1-rpc-1',
        actorId: 'root',
        systemPin: true,
        scope: 'global',
        topic: 'Pinned note RPC check',
        content: 'Managed via canonical note.create / note.unpin RPCs',
      },
    });
    assert.equal(created.id, 'note-d1-rpc-1');
    assert.equal(created.systemPin, true);

    const unpinned = await kc.request<{ unpinned: boolean; seq: number }>({
      op: 'note.unpin',
      actorId: 'root',
      noteId: 'note-d1-rpc-1',
    });
    assert.equal(unpinned.unpinned, true);

    const afterRow = kernelDb.raw
      .prepare(`SELECT json_extract(meta, '$.systemPin') AS pin FROM messages_meta WHERE id = ?`)
      .get('note-d1-rpc-1') as { pin: number } | undefined;
    assert.equal(afterRow?.pin, 0);
  });
});

describe('P0 Console Contract Fixes (F1)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let uploadsDir: string;
  let settingsPath: string;
  let workRoot: string;
  let socketPath: string;
  let kernelDb: ReturnType<typeof openKernelDb>;
  let kernel: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;
  let issueId: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-p0-f1-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    uploadsDir = path.join(tmpDir, 'uploads');
    settingsPath = path.join(tmpDir, 'settings.json');
    workRoot = path.join(tmpDir, 'work');
    socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(workRoot, { recursive: true });

    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    kc = new KernelClient(socketPath);
    await kc.connect();

    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'google/gemini-2.5-pro',
      },
    });

    const created = await kc.request<{ id: string; seq: number }>({
      op: 'issue.create',
      issue: {
        title: 'Owner approval test issue',
        body: 'Needs approve/reject challenge check',
        exposeToOwner: true,
        createdBy: 'agent1',
      },
    });
    issueId = created.id;

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      workFileRoots: [workRoot],
      availableModels: ['google/gemini-2.5-pro'],
      defaultModel: 'google/gemini-2.5-pro',
      maxBodyBytes: 64 * 1024,
    });
    baseUrl = gw.address().url;
  });

  after(async () => {
    await gw.close();
    await kc.close();
    await kernel.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('POST /api/issues/:id/challenge/:verb is retired (404) after D5 business-approval removal', async () => {
    for (const verb of ['approve', 'reject'] as const) {
      const res = await fetchJson(`${baseUrl}/api/issues/${encodeURIComponent(issueId)}/challenge/${verb}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 404, `retired challenge/${verb} should return 404`);
    }
  });

  it('returns 404 for retired empty-shell routes GET /api/model-outage and GET /api/live/tide', async () => {
    const outageRes = await fetchJson(`${baseUrl}/api/model-outage`);
    assert.equal(outageRes.status, 404);

    const tideRes = await fetchJson(`${baseUrl}/api/live/tide`);
    assert.equal(tideRes.status, 404);
  });
});

describe('S1 Gate 4 soak parity fixes (Console-required fields)', () => {
  it('fixes memory sources, rounds rev/trigger.inputs, issue ownerReplies/sources/progress/meta, deliverable live, and feed uploads/images', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-s1-soak-parity-'));
    const dbPath = path.join(tmpDir, 'kernel.sqlite');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const workRoot = path.join(tmpDir, 'work');
    fs.mkdirSync(workRoot, { recursive: true });

    const kernelDb = openKernelDb(dbPath);
    const kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernelServer.start();

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      workFileRoots: [workRoot],
      buildId: 's1-soak-test',
    });

    const baseUrl = gw.address().url;
    const now = Date.now();

    try {
      // Seed actors
      kernelDb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'root', 'root', NULL, NULL, 'idle', 'gemini-3-flash', ?, 0, 0, ?),
                  ('agent2', 'worker', 'worker2', 'agent1', 'agent1', 'idle', 'gemini-3-flash', ?, 0, 0, ?)`,
        )
        .run(workRoot, now - 5_000, workRoot, now - 4_000);

      // 1. GET /api/memory retired in -> returns 404
      const memRes = await fetchJson(`${baseUrl}/api/memory`);
      assert.equal(memRes.status, 404);

      // 2. GET /api/agents/:agent/rounds -> $.rev is string, $.rounds[*].trigger.inputs is object map (not array)
      kernelDb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('input901', 'agent2', 't1', 'user', 'input', 'Owner prompt', NULL, 10, 0, ?, ?),
                  ('message902', 'agent2', 't2', 'assistant', 'message', 'Done report', NULL, 20, 0, ?, ?)`,
        )
        .run(
          now - 4_000,
          JSON.stringify({ trigger: { kind: 'user', refs: ['input901'], inputs: { input901: { owner: true } } } }),
          now - 3_000,
          JSON.stringify({}),
        );

      const roundsRes = await fetchJson(`${baseUrl}/api/agents/agent2/rounds?limit=10`);
      assert.equal(roundsRes.status, 200);
      assert.equal(typeof roundsRes.body.rev, 'string', 'WireRounds.rev must be string');
      assert.equal(roundsRes.body.rev, String(roundsRes.body.seq));
      const rounds = roundsRes.body.rounds as Array<Record<string, unknown>>;
      assert.equal(rounds.length, 2);
      for (const rd of rounds) {
        const trig = rd.trigger as Record<string, unknown>;
        if (trig.inputs !== undefined) {
          assert.equal(Array.isArray(trig.inputs), false, 'trigger.inputs must not be an array');
          assert.equal(typeof trig.inputs, 'object', 'trigger.inputs must be a Record<string, TriggerInput>');
        }
      }
      const userRound = rounds.find((r) =>
        ((r.trigger as { refs: string[] }).refs ?? []).includes('input901'),
      );
      assert.ok(userRound);
      assert.deepEqual(
        (userRound.trigger as { inputs?: Record<string, unknown> }).inputs,
        { input901: { owner: true } },
      );

      // 3. GET /api/issues/:id, /api/issues, /api/graph, /api/feed ->
      //    ownerReplies is number (count), sources preserved on issue/history/bodies, progress.sources normalized,
      //    projectWireIssue exposes mark/reason/result/closedBy/ownerReplies/sources
      kernelDb.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES ('I901', 901, 'Soak issue parity', 'Body text', 'todo', 1, 'agent2', NULL, ?, ?, ?)`,
        )
        .run(
          now - 4_000,
          now - 1_000,
          JSON.stringify({
            sources: ['input555', 'message666'],
            mark: 'pinned',
            ownerReplies: 2,
            reason: 'tracking',
            result: 'partial',
            closedBy: 'agent1',
            progress: { text: 'Halfway done', at: now - 1_500 },
            history: [
              {
                type: 'created',
                at: now - 4_000,
                by: 'agent1',
                sources: ['input555'],
              },
            ],
          }),
        );
      // Add 1 live user reply in inbox for I901
      kernelDb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('agent2', 'user', 'user_message', 'I901', ?, 'now', ?, ?)`,
        )
        .run(JSON.stringify({ text: 'Owner follow-up' }), now - 500, now - 500);

      const detailRes = await fetchJson(`${baseUrl}/api/issues/I901`);
      assert.equal(detailRes.status, 200);
      assert.equal(typeof detailRes.body.ownerReplies, 'number', 'ownerReplies must be a number for Console replied()');
      assert.equal(detailRes.body.ownerReplies, 3, 'ownerReplies merges meta count (2) + live user reply (1)');
      // Contract A12: issue & history sources strictly stay []
      assert.deepEqual(detailRes.body.sources, []);
      const bodies = detailRes.body.bodies as Array<Record<string, unknown>>;
      assert.deepEqual(bodies[0].sources, []);
      const history = detailRes.body.history as Array<Record<string, unknown>>;
      assert.deepEqual(history[0].sources, []);
      const progress = detailRes.body.progress as Record<string, unknown>;
      assert.ok(Array.isArray(progress.sources), 'progress.sources must always be an array');

      const listRes = await fetchJson(`${baseUrl}/api/issues?state=open&limit=20`);
      assert.equal(listRes.status, 200);
      const listIssues = listRes.body.issues as Array<Record<string, unknown>>;
      const listed = listIssues.find((i) => i.id === 'I901');
      assert.ok(listed);
      assert.equal(listed.sources, undefined);
      assert.equal(listed.progress, undefined);
      assert.equal(listed.ownerReplies, 2);
      assert.equal(listed.mark, 'pinned');
      assert.equal(listed.reason, 'tracking');
      assert.equal(listed.result, 'partial');
      assert.equal(listed.closedBy, 'agent1');

      const feedRes = await fetchJson(`${baseUrl}/api/feed?limit=20`);
      assert.equal(feedRes.status, 200);
      assert.deepEqual(feedRes.body.issues, []);

      // 4. GET /api/deliverables/:path/:v -> $.live populated with { hash, size }
      const delivFile = path.join(workRoot, 'sample.html');
      fs.writeFileSync(delivFile, '<html><head><title>Sample</title></head><body>Hi</body></html>', 'utf8');
      const delivRes = await fetchJson(
        `${baseUrl}/api/deliverables/${encodeURIComponent(delivFile)}/1`,
      );
      assert.equal(delivRes.status, 200);
      const live = delivRes.body.live as Record<string, unknown> | undefined;
      assert.ok(live && typeof live === 'object', 'deliverable view must include live metadata');
      assert.equal(live.hash, delivRes.body.hash);
      assert.equal(live.size, delivRes.body.size);

      // 5. Historical feed item forwards meta.uploads and meta.images
      kernelDb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('input950', 'agent1', NULL, 'user', 'input', 'See screenshot', NULL, 5, 0, ?, ?)`,
        )
        .run(
          now - 200,
          JSON.stringify({
            to: 'agent1',
            content: 'See screenshot',
            uploads: [{ id: '11111111-2222-3333-4444-555555555555', url: '/api/files/11111111-2222-3333-4444-555555555555', name: 'shot.png', mime: 'image/png', size: 123 }],
            images: [{ url: '/api/images/abc', name: 'shot.png' }],
          }),
        );

      const feedImgRes = await fetchJson(`${baseUrl}/api/feed`);
      assert.equal(feedImgRes.status, 200);
      const feed = feedImgRes.body.feed as Array<Record<string, unknown>>;
      const imgItem = feed.find((f) => f.ref === 'input950');
      assert.ok(imgItem, 'input950 should appear in feed');
      assert.ok(Array.isArray(imgItem.uploads) && imgItem.uploads.length === 1);
      assert.ok(Array.isArray(imgItem.images) && imgItem.images.length === 1);
    } finally {
      await gw.close();
      await kernelServer.close();
      kernelDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Wave 5 Track 1: Soak Read-API Parity, P0-B Business Endpoints, External Mounts & Stub Trim', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let uploadsDir: string;
  let settingsPath: string;
  let workRoot: string;
  let socketPath: string;
  let kernelDb: ReturnType<typeof openKernelDb>;
  let kernel: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;

  const NOW = Date.now();

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-w5t1-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    uploadsDir = path.join(tmpDir, 'uploads');
    settingsPath = path.join(tmpDir, 'settings.json');
    workRoot = path.join(tmpDir, 'work');
    socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(workRoot, { recursive: true });

    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    kc = new KernelClient(socketPath);
    await kc.connect();

    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'google/gemini-2.5-pro',
        spentCents: 120,
      },
    });
    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'agent2',
        kind: 'worker',
        name: 'WorkerA',
        parentId: 'agent1',
        projectId: 'proj-alpha',
        status: 'running',
        model: 'anthropic/claude-sonnet-4',
        spentCents: 45,
      },
    });

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      workFileRoots: [workRoot],
      availableModels: ['google/gemini-2.5-pro', 'anthropic/claude-sonnet-4'],
      defaultModel: 'google/gemini-2.5-pro',
      maxBodyBytes: 64 * 1024,
      maxUploadBytes: 64 * 1024,
    });
    baseUrl = gw.address().url;
  });

  after(async () => {
    await gw.close();
    await kc.close();
    await kernel.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('closes all Console Read-API soak field gaps (overview, rounds, issues, graph, docs, deliverables)', async () => {
    // 1. Overview retired in -> returns 404
    const ovRes = await fetchJson(`${baseUrl}/api/overview`);
    assert.equal(ovRes.status, 404);

    // 2. Agents rounds: $.rev + actions, children, failed, trigger.inputs, trigger.messages
    kernelDb.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES ('input501', 'agent2', 't1', 'user', 'input', 'Run task', NULL, 20, 5, ?, ?),
                ('message502', 'agent2', 't2', 'assistant', 'message', 'Report done', 'tr1', 50, 10, ?, ?)`,
      )
      .run(NOW - 2000, JSON.stringify({ children: ['agent3'] }), NOW - 1000, JSON.stringify({}));

    const roundsRes = await fetchJson(`${baseUrl}/api/agents/agent2/rounds?limit=10`);
    assert.equal(roundsRes.status, 200);
    assert.equal(typeof roundsRes.body.rev, 'string');
    assert.equal(roundsRes.body.rev, String(roundsRes.body.seq));
    const rounds = roundsRes.body.rounds as Array<Record<string, unknown>>;
    assert.equal(rounds.length, 2);
    for (const rd of rounds) {
      assert.ok(Array.isArray(rd.actions));
      assert.ok(Array.isArray(rd.children));
      assert.equal(typeof rd.failed, 'number');
      const trig = rd.trigger as { inputs?: Record<string, unknown>; messages: unknown[] };
      if (trig.inputs !== undefined) {
        assert.equal(Array.isArray(trig.inputs), false);
        assert.equal(typeof trig.inputs, 'object');
      }
      assert.ok(Array.isArray(trig.messages));
    }
    const inputRound = rounds.find((r) => Boolean((r.trigger as { inputs?: Record<string, unknown> }).inputs?.input501));
    assert.ok(inputRound);
    assert.deepEqual(inputRound.children, ['agent3']);

    // 3. Issue detail + list + graph: blockedBy, ownerReplies, replies, quotes, mark/due/wakeAt/revisitAt/closedBy/reason/result/moved*, files, notes, history fields
    const deliverablePath = path.join(workRoot, 'wave5-report.md');
    fs.writeFileSync(deliverablePath, '# Wave 5 Report\n\nAll good.\n', 'utf8');

    await kc.request({
      op: 'issue.create',
      issue: { id: 'I700', num: 700, title: 'Blocker issue', projectId: 'proj-alpha' },
    });
    await kc.request({
      op: 'issue.create',
      issue: {
        id: 'I701',
        num: 701,
        title: 'Blocked target issue',
        body: `See [[${deliverablePath}]]`,
        projectId: 'proj-alpha',
        assigneeId: 'agent2',
        parentId: 'I700',
        meta: {
          mark: 'pinned',
          due: NOW + 86_400_000,
          wakeAt: NOW + 3_600_000,
          revisitAt: NOW + 7_200_000,
          movedAt: NOW - 500,
          movedBy: 'agent1',
          movedWhy: 're-scoped',
          quotes: { q1: { text: 'quoted' } },
          replies: [{ id: 'hist-r1', text: 'Historical reply', from: 'agent1', at: NOW - 1000 }],
          ownerReplies: [{ id: 'own-r1', text: 'Owner approved', from: 'user', at: NOW - 900 }],
          startsApprovalRound: true,
          why: 'needed for staging',
        },
      },
    });
    await kc.request({ op: 'issue.dep.add', issueId: 'I701', blockedById: 'I700' });
    await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'agent2',
        senderId: 'user',
        kind: 'user_message',
        refId: 'I701',
        payload: { text: 'Live owner reply on I701' },
      },
    });
    // Linked note in messages_meta (tests $.notes non-empty fallback when meta.notes absent)
    kernelDb.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES ('note701', 'agent2', NULL, 'assistant', 'note', 'Linked issue note', NULL, 10, 0, ?, ?)`,
      )
      .run(NOW - 300, JSON.stringify({ issue: 'I701', content: 'Linked issue note body' }));

    const detailRes = await fetchJson(`${baseUrl}/api/issues/I701`);
    assert.equal(detailRes.status, 200);
    assert.deepEqual(detailRes.body.blockedBy, ['I700']);
    assert.equal(detailRes.body.ready, false);
    assert.equal(detailRes.body.mark, 'pinned');
    assert.equal(detailRes.body.due, NOW + 86_400_000);
    assert.equal(detailRes.body.wakeAt, NOW + 3_600_000);
    assert.equal(detailRes.body.revisitAt, NOW + 7_200_000);
    assert.equal(detailRes.body.movedAt, NOW - 500);
    assert.equal(detailRes.body.movedBy, 'agent1');
    assert.equal(detailRes.body.movedWhy, 're-scoped');
    assert.deepEqual(detailRes.body.quotes, { q1: { text: 'quoted' } });
    assert.deepEqual(detailRes.body.sources, []);
    const replies = detailRes.body.replies as Array<Record<string, unknown>>;
    assert.ok(replies.length >= 2, 'replies merges migrated meta.replies + live inbox replies');
    assert.equal(typeof detailRes.body.ownerReplies, 'number');
    assert.ok((detailRes.body.ownerReplies as number) >= 2, 'ownerReplies counts migrated + live user replies');
    const notes = detailRes.body.notes as Array<Record<string, unknown>>;
    assert.equal(notes.length, 1);
    assert.equal(notes[0].note, 'note701');
    const files = detailRes.body.files as Array<Record<string, unknown>>;
    assert.equal(files.length, 1);
    const history = detailRes.body.history as Array<Record<string, unknown>>;
    assert.ok(history.length >= 1);
    assert.deepEqual(history[0].blockedBy, ['I700']);
    assert.equal(history[0].parent, 'I700');
    assert.equal(history[0].due, NOW + 86_400_000);
    assert.equal(typeof history[0].priority, 'number');

    // Closed issue exposes closedBy, reason, result
    await kc.request({
      op: 'issue.create',
      issue: {
        id: 'I702',
        num: 702,
        title: 'Closed issue',
        status: 'done',
        meta: { closedBy: 'agent1', reason: 'completed', result: 'merged' },
      },
    });
    const closedDetail = await fetchJson(`${baseUrl}/api/issues/I702`);
    assert.equal(closedDetail.body.closedBy, 'agent1');
    assert.equal(closedDetail.body.reason, 'completed');
    assert.equal(closedDetail.body.result, 'merged');

    // 4. GET /api/graph, /api/issues, /api/graph?parts=docs, /api/deliverables/:path/:v
    await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'report',
        payload: { text: `Report ready: [[${deliverablePath}]]` },
      },
    });

    const issuesRes = await fetchJson(`${baseUrl}/api/issues?state=open&limit=20`);
    const listed701 = (issuesRes.body.issues as Array<Record<string, unknown>>).find(
      (i) => i.id === 'I701',
    );
    assert.deepEqual(listed701?.blockedBy, ['I700']);

    const feedRes = await fetchJson(`${baseUrl}/api/feed`);
    const feed = feedRes.body.feed as Array<Record<string, unknown>>;
    assert.ok(feed.length >= 1);
    for (const item of feed) {
      assert.ok(
        item.author && typeof (item.author as { kind?: unknown }).kind === 'string',
        'every feed item (user and report) must have $.feed[*].author',
      );
    }

    const delivRes = await fetchJson(
      `${baseUrl}/api/deliverables/${encodeURIComponent(deliverablePath)}/1`,
    );
    assert.equal(delivRes.status, 200);
    assert.deepEqual(delivRes.body.assets, { state: 'none', names: [] });
  });

  it('supports real file & image upload/retrieval with security headers, size limits, and traversal protection', async () => {
    // 1. File round-trip
    const payloadBytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x41, 0x42]);
    const upFile = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': 'sample.bin',
      },
      body: payloadBytes,
    });
    assert.equal(upFile.status, 200);
    assert.equal(upFile.body.ok, true);
    assert.equal(upFile.body.size, payloadBytes.byteLength);
    assert.equal(upFile.body.name, 'sample.bin');

    const getFile = await fetch(`${baseUrl}${upFile.body.url}`);
    assert.equal(getFile.status, 200);
    assert.equal(getFile.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(getFile.headers.get('content-security-policy'), 'sandbox');
    assert.deepEqual(Buffer.from(await getFile.arrayBuffer()), payloadBytes);

    // Active HTML upload gets Content-Disposition: attachment
    const upHtml = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/html', 'X-File-Name': 'evil.html' },
      body: '<script>alert(1)</script>',
    });
    const getHtml = await fetch(`${baseUrl}${upHtml.body.url}`);
    assert.equal(getHtml.status, 200);
    assert.match(getHtml.headers.get('content-disposition') ?? '', /^attachment;/);
    assert.equal(getHtml.headers.get('content-security-policy'), 'sandbox');

    // 2. Image round-trip (content-addressed)
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const upImg = await fetchJson(`${baseUrl}/api/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: pngBytes,
    });
    assert.equal(upImg.status, 200);
    assert.equal(typeof upImg.body.blob, 'string');
    const getImg = await fetch(`${baseUrl}${upImg.body.url}`);
    assert.equal(getImg.status, 200);
    assert.equal(getImg.headers.get('content-type'), 'image/png');
    assert.equal(getImg.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(getImg.headers.get('content-security-policy'), 'sandbox');
    assert.deepEqual(Buffer.from(await getImg.arrayBuffer()), pngBytes);

    // 3. Path traversal & size limit guards
    const travFile = await fetchJson(`${baseUrl}/api/files/${encodeURIComponent('..%2Fsecret')}`);
    assert.equal(travFile.status, 400);
    const travImg = await fetchJson(`${baseUrl}/api/images/not-a-sha256`);
    assert.equal(travImg.status, 400);

    const oversized = Buffer.alloc(70 * 1024, 0x61);
    const bigRes = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: oversized,
    });
    assert.equal(bigRes.status, 413);
    assert.equal(bigRes.body.code, 'PAYLOAD_TOO_LARGE');
  });

  it('persists non-secret hot-config settings across Gateway restarts and strictly rejects secrets', async () => {
    // Reject secret keys and secret values
    const badKey = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'openai_api_key', value: 'hello' }),
    });
    assert.equal(badKey.status, 400);
    assert.equal(badKey.body.code, 'SECRET_NOT_ALLOWED');

    const badVal = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { note: 'sk-' + '1234567890abcdefghij' } }),
    });
    assert.equal(badVal.status, 400);
    assert.equal(badVal.body.code, 'SECRET_NOT_ALLOWED');

    // Persist valid non-secret settings via PUT & POST
    const putRes = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: { contextWindow: 400000, uiDensity: 'compact', featureFlags: { fastGraph: true } },
      }),
    });
    assert.equal(putRes.status, 200);
    assert.equal((putRes.body.settings as Record<string, unknown>).contextWindow, 400000);

    // Start a second GatewayServer against the same settingsPath -> persisted settings load immediately
    const gw2 = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
    });
    try {
      const get2 = await fetchJson(`${gw2.address().url}/api/settings`);
      assert.equal(get2.status, 200);
      const s = get2.body.settings as Record<string, unknown>;
      assert.equal(s.contextWindow, 400000);
      assert.equal(s.uiDensity, 'compact');
    } finally {
      await gw2.close();
    }
  });

  it('returns real runtime status for /api/resources', async () => {
    const resResp = await fetchJson(`${baseUrl}/api/resources`);
    assert.equal(resResp.status, 200);
    const machines = resResp.body.machines as Array<Record<string, unknown>>;
    assert.equal(machines.length, 1);
    assert.ok(typeof machines[0].cpus === 'number' && (machines[0].cpus as number) >= 1);
    const providers = resResp.body.providers as Array<Record<string, unknown>>;
    assert.ok(providers.some((p) => p.provider === 'google'));
    assert.ok(providers.some((p) => p.provider === 'anthropic'));
    const samples = resResp.body.samples as Array<Record<string, unknown>>;
    assert.equal(samples.length, 1);
  });

  it('retires dead legacy VNC/external-mount/stub routes to 404 while keeping active compat read routes at 200', async () => {
    for (const [method, route] of [
      ['POST', '/api/handover/vnc/start'],
      ['GET', '/api/browser/status'],
      ['POST', '/api/owner-keys/challenge'],
      ['GET', '/api/captures'],
      ['GET', '/api/magpie'],
      ['GET', '/api/dev/agents/agent1/trail'],
      ['POST', '/api/renew'],
      ['POST', '/api/credentials/openai/set'],
      ['POST', '/api/timers/1/pause'],
      ['POST', '/api/reminders/1/ack'],
      ['POST', '/api/model-outage/simulate'],
      ['GET', '/api/graph'],
      ['GET', '/api/dream'],
      ['GET', '/api/overview'],
      ['POST', '/api/overview/refresh'],
      ['GET', '/api/memory'],
      ['GET', '/api/ultra'],
      ['GET', '/api/model-outage'],
      ['GET', '/api/live/tide'],
      ['GET', '/api/usage/proj1'],
    ] as const) {
      const r = await fetchJson(`${baseUrl}${route}`, {
        method,
        headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(r.status, 404, `${method} ${route} should return 404 after retirement`);
      assert.equal(r.body.code, 'NOT_FOUND');
    }
  });

  it('never drops events in getFeed({ after }) under concurrent POST /api/issues/:id/say writes', async () => {
    // 1. Unit-level cursor invariant: getFeed({ after }) must NOT advance `at` past unseen rows
    //    even if a non-feed or later inbox row raises getLatestFeedSeq().
    const initFeed = gw.store.getFeed({ limit: 100 });
    const startCursor = 'at' in initFeed ? initFeed.at : 0;

    // Insert a non-feed alarm row with higher seq; getFeed({ after: startCursor }) returns 0 items
    // and MUST keep `at === startCursor` (never jump to the alarm's seq).
    await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'agent1',
        senderId: 'agent1',
        kind: 'alarm',
        deliverAt: Date.now() + 600_000,
        payload: { text: 'non-feed alarm' },
      },
    });
    const emptyDelta = gw.store.getFeed({ after: startCursor, limit: 50 });
    assert.equal(emptyDelta.feed.length, 0);
    assert.equal('at' in emptyDelta ? emptyDelta.at : -1, startCursor);

    // 2. Concurrent write stress: fire 40 concurrent POST /api/issues/I701/say requests in rapid waves
    //    while stepping getFeed({ after }) and verify 40/40 unique messages arrive.
    const TOTAL = 40;
    const expected = new Set<string>();
    const received = new Set<string>();
    let cursor = startCursor;

    // Fire 4 waves of 10 concurrent writes to exercise poll/commit interleaving
    for (let wave = 0; wave < 4; wave += 1) {
      const batch: Promise<unknown>[] = [];
      for (let j = 0; j < 10; j += 1) {
        const idx = wave * 10 + j;
        const msg = `sse-race-msg-${idx}`;
        expected.add(msg);
        batch.push(
          fetchJson(`${baseUrl}/api/issues/I701/say`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: msg }),
          }).then((r) => assert.equal(r.status, 200)),
        );
      }
      await Promise.all(batch);
      const step = gw.store.getFeed({ after: cursor, limit: 20 });
      for (const item of step.feed) {
        if (item.text && item.text.startsWith('sse-race-msg-')) {
          received.add(item.text);
        }
      }
      if ('at' in step) cursor = step.at;
    }

    while (received.size < TOTAL) {
      const step = gw.store.getFeed({ after: cursor, limit: 20 });
      if (step.feed.length === 0) break;
      for (const item of step.feed) {
        if (item.text && item.text.startsWith('sse-race-msg-')) {
          received.add(item.text);
        }
      }
      if ('at' in step) cursor = step.at;
    }

    assert.equal(received.size, TOTAL, 'must receive all 40 concurrent messages with 0 drops');
    for (const msg of expected) {
      assert.ok(received.has(msg), `missing message ${msg}`);
    }
  });
});

interface TimerWireRecord {
  id: string;
  seq?: number;
  kind: 'alarm' | 'periodic' | 'wait';
  target_actor_id: string;
  sender_id?: string;
  deliver_at?: number;
  interval_ms?: number;
  command?: string;
  payload?: unknown;
  status: string;
  created_at: number;
  from: string;
  to: string[];
  at: number;
  every: number | null;
  text: string;
  dream?: true;
  paused?: true;
}

async function fetchTimers(baseUrl: string): Promise<{
  status: number;
  body: { timers: TimerWireRecord[] };
}> {
  const res = await fetch(`${baseUrl}/api/timers`);
  const body = (await res.json()) as { timers: TimerWireRecord[] };
  return { status: res.status, body };
}

describe('P0 GET /api/timers legacy Console contract (F4)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let uploadsDir: string;
  let settingsPath: string;
  let workRoot: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernel: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;

  const baseNow = Date.now();
  const alarmDeliverAt = baseNow + 300_000;
  const bodyAlarmDeliverAt = baseNow + 400_000;
  const emptyAlarmDeliverAt = baseNow + 500_000;
  const waitUntilAt = baseNow + 600_000;
  const longText = `Prefix ${'x'.repeat(160)}`;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-p0-timers-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    uploadsDir = path.join(tmpDir, 'uploads');
    settingsPath = path.join(tmpDir, 'settings.json');
    workRoot = path.join(tmpDir, 'work');
    socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(workRoot, { recursive: true });

    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    kc = new KernelClient(socketPath);
    await kc.connect();

    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'google/gemini-2.5-pro',
      },
    });
    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'agent2',
        kind: 'worker',
        name: 'Worker',
        parentId: 'agent1',
        status: 'idle',
      },
    });

    // 1. Future inbox alarm with multiline text payload
    await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'agent2',
        senderId: 'agent1',
        kind: 'alarm',
        deliverAt: alarmDeliverAt,
        payload: { text: '\n  Remind worker to check deploy  \nSecond line details' },
      },
    });

    // 2. Future inbox alarm with body + explicit to[] + every + >120 chars
    await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'agent2',
        senderId: 'agent1',
        kind: 'alarm',
        deliverAt: bodyAlarmDeliverAt,
        payload: { body: longText, to: ['agent2', 'agent1'], every: 120_000 },
      },
    });

    // 3. Future inbox alarm with empty payload
    await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'agent1',
        senderId: 'agent1',
        kind: 'alarm',
        deliverAt: emptyAlarmDeliverAt,
        payload: {},
      },
    });

    // 5. Waiting actor_waits ('until')
    kernelDb.raw
      .prepare(
        `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at)
         VALUES (?, ?, 'until', NULL, ?, ?, 'waiting', ?)`,
      )
      .run('wait-1', 'agent2', waitUntilAt, 'Check CI pipeline status\nsecond line', baseNow - 5_000);

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      workFileRoots: [workRoot],
      availableModels: ['google/gemini-2.5-pro'],
      defaultModel: 'google/gemini-2.5-pro',
      maxBodyBytes: 64 * 1024,
    });
    baseUrl = gw.address().url;
  });

  after(async () => {
    await gw.close();
    await kc.close();
    await kernel.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns legacy Console fields (to[], from, at, every, text, id) alongside existing fields for alarm and wait timers', async () => {
    const res = await fetchTimers(baseUrl);
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.timers));
    assert.equal(res.body.timers.length, 4);

    const alarms = res.body.timers.filter((t) => t.kind === 'alarm');
    assert.equal(alarms.length, 3);

    // Alarm 1: standard text payload
    const alarm1 = alarms.find((t) => t.deliver_at === alarmDeliverAt);
    assert.ok(alarm1, 'expected alarm1');
    assert.match(alarm1.id, /^inbox:\d+$/);
    assert.equal(typeof alarm1.seq, 'number');
    assert.equal(alarm1.target_actor_id, 'agent2');
    assert.equal(alarm1.sender_id, 'agent1');
    assert.equal(alarm1.deliver_at, alarmDeliverAt);
    assert.deepEqual(alarm1.payload, { text: '\n  Remind worker to check deploy  \nSecond line details' });
    assert.deepEqual(alarm1.to, ['agent2']);
    assert.equal(alarm1.from, 'agent1');
    assert.equal(alarm1.at, alarmDeliverAt);
    assert.equal(alarm1.every, null);
    assert.equal(alarm1.text, 'Remind worker to check deploy');

    // Alarm 2: body payload with explicit to[], every, and truncation at 120 chars
    const alarm2 = alarms.find((t) => t.deliver_at === bodyAlarmDeliverAt);
    assert.ok(alarm2, 'expected alarm2');
    assert.deepEqual(alarm2.to, ['agent2', 'agent1']);
    assert.equal(alarm2.from, 'agent1');
    assert.equal(alarm2.at, bodyAlarmDeliverAt);
    assert.equal(alarm2.every, 120_000);
    assert.equal(alarm2.text.length, 120);
    assert.ok(alarm2.text.endsWith('…'));

    // Alarm 3: empty payload still yields safe strings/arrays
    const alarm3 = alarms.find((t) => t.deliver_at === emptyAlarmDeliverAt);
    assert.ok(alarm3, 'expected alarm3');
    assert.deepEqual(alarm3.to, ['agent1']);
    assert.equal(alarm3.from, 'agent1');
    assert.equal(alarm3.at, emptyAlarmDeliverAt);
    assert.equal(alarm3.every, null);
    assert.equal(alarm3.text, '');

    // Wait timer
    const waitTimer = res.body.timers.find((t) => t.id === 'wait-1');
    assert.ok(waitTimer, 'expected wait-1');
    assert.equal(waitTimer.kind, 'wait');
    assert.equal(waitTimer.target_actor_id, 'agent2');
    assert.equal(waitTimer.deliver_at, waitUntilAt);
    assert.deepEqual(waitTimer.payload, { next: 'Check CI pipeline status\nsecond line' });
    assert.deepEqual(waitTimer.to, ['agent2']);
    assert.equal(waitTimer.from, 'agent2');
    assert.equal(waitTimer.at, waitUntilAt);
    assert.equal(waitTimer.every, null);
    assert.equal(waitTimer.text, 'Check CI pipeline status');
  });

  it('never crashes legacy Console Timers.tsx rendering expressions (t.to.map, t.from, t.at, t.text)', async () => {
    const res = await fetchTimers(baseUrl);
    assert.equal(res.status, 200);
    const list = res.body.timers.filter((t) => !t.dream).sort((a, b) => a.at - b.at);
    assert.equal(list.length, 4);

    for (const t of list) {
      assert.equal(typeof t.id, 'string');
      assert.ok(t.id.length > 0);
      assert.ok(Array.isArray(t.to), `timer ${t.id} must have to: string[]`);
      assert.ok(t.to.every((recipient) => typeof recipient === 'string'));
      assert.equal(typeof t.from, 'string', `timer ${t.id} must have from: string`);
      assert.equal(typeof t.at, 'number', `timer ${t.id} must have at: number`);
      assert.ok(Number.isFinite(t.at), `timer ${t.id} must have finite at`);
      assert.equal(typeof t.text, 'string', `timer ${t.id} must have text: string`);
      assert.ok(t.every === null || (typeof t.every === 'number' && Number.isFinite(t.every)));

      // Exact expressions from plus-console/src/features/board/Timers.tsx lines 39-41 & 68
      const toLabel = t.to.map((x) => x).join('、');
      const isSelf = t.to.length === 1 && t.to[0] === t.from;
      const firstLine = t.text.split('\n')[0] ?? '';
      assert.equal(typeof toLabel, 'string');
      assert.equal(typeof isSelf, 'boolean');
      assert.equal(typeof firstLine, 'string');
    }
  });

  async function cancel(id: string) {
    const res = await fetch(`${baseUrl}/api/timers/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    const body = await res.json() as { ok: boolean };
    assert.equal(body.ok, res.status === 200);
    return res.status;
  }

  it('rejects malformed or non-timer inbox IDs before cancellation and passes only the exact listed sequence', async (t) => {
    assert.ok(gw.bridge instanceof UnixKernelBridge);
    const alarms = (await fetchTimers(baseUrl)).body.timers.filter((timer) => timer.kind === 'alarm');
    assert.ok(alarms.length > 0 && typeof alarms[0]!.seq === 'number');
    const cancelTimer = t.mock.method(gw.bridge, 'cancelInboxTimer', async () => ({ cancelled: true }));
    for (const id of ['inbox:42bad', 'inbox:bad', 'inbox:0', 'inbox:-42', 'inbox:9007199254740993']) {
      assert.equal(await cancel(id), 400, id);
    }
    assert.equal(await cancel('inbox:999999'), 404, 'unlisted inbox seq must be rejected');
    assert.equal(cancelTimer.mock.callCount(), 0);
    assert.equal(await cancel(alarms[0]!.id), 200);
    assert.deepEqual(cancelTimer.mock.calls.map(call => call.arguments), [[alarms[0]!.seq]]);
  });

  it('cancels waits and rejects missing timers', async () => {
    assert.equal(await cancel('missing'), 404);
    const remaining = (await fetchTimers(baseUrl)).body.timers;
    assert.equal(remaining.length, 4);
    assert.ok(remaining.some(timer => timer.id === 'wait-1'));
    assert.equal(await cancel('wait-1'), 200);
    assert.equal(await cancel('wait-1'), 404);
    const alarms = (await fetchTimers(baseUrl)).body.timers;
    assert.equal(alarms.length, 3);
    assert.ok(alarms.every(timer => timer.kind === 'alarm'));
    assert.equal(await cancel(alarms[0].id), 200);
    assert.equal(await cancel(alarms[0].id), 404);
    assert.deepEqual((await fetchTimers(baseUrl)).body.timers, alarms.slice(1));
  });

  it('lists and cancels one-shot and daily user reminders before delivery and rearming', async () => {
    const post = async (body: string, deliverAt?: number, when?: string, kind = 'message') => {
      const { inboxSeq } = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind, deliverAt, payload: { body, when } },
      });
      return `inbox:${inboxSeq}`;
    };
    const immediate = await post('immediate');
    const due = Date.now() + 1_500;
    const once = await post('once', due);
    const daily = await post('daily', undefined, '2s every 1d');
    const control = await post('control', undefined, '2s every 1d', 'reminder');
    const timers = (await fetchTimers(baseUrl)).body.timers;
    assert.ok(!timers.some(t => t.id === immediate));
    assert.equal(await cancel(immediate), 404);
    for (const [id, text, every] of [[once, 'once', null], [daily, 'daily', 86_400_000]] as const) {
      const timer = timers.find(t => t.id === id);
      assert.deepEqual(timer?.to, ['user']);
      assert.equal(timer?.text, text);
      assert.equal(timer?.every, every);
      assert.equal(await cancel(id), 200);
    }
    const remaining = (await fetchTimers(baseUrl)).body.timers;
    assert.ok(!remaining.some(t => t.id === once || t.id === daily));
    assert.ok(remaining.some(t => t.id === control));

    // Wait for the later control to rearm so a stalled scheduler cannot give a false pass.
    const controlAt = remaining.find(t => t.id === control)!.at;
    const rearmed = kernelDb.raw.prepare("SELECT 1 FROM inbox WHERE target_actor_id = 'user' AND deliver_at > ?");
    while (!rearmed.get(controlAt) && Date.now() < controlAt + 3_000) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const rows = kernelDb.raw.prepare(`
      SELECT json_extract(payload, '$.body') AS body, delivered_at IS NOT NULL AS delivered
      FROM inbox WHERE target_actor_id = 'user' AND deliver_at >= ? ORDER BY seq
    `).all(due);
    assert.deepEqual(rows.map(r => [r.body, r.delivered]), [
      ['once', 0], ['daily', 0], ['control', 1], ['control', 0],
    ]);
  });

  it('exposes the successor of an immediate reminder and lets the owner cancel it', async () => {
    const { inboxSeq } = await kc.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { targetActorId: 'user', senderId: 'agent1', kind: 'message', payload: { body: 'immediate repeat', when: '0s every 1h' } },
    });
    await kc.request({ op: 'inbox.drain', seqs: [inboxSeq] });
    const [timer] = (await fetchTimers(baseUrl)).body.timers.filter(t => t.text === 'immediate repeat');
    assert.ok(timer && timer.seq !== inboxSeq);
    assert.equal(timer.every, 3_600_000);
    assert.equal(await cancel(timer.id), 200);
    assert.ok(!gw.store.listPendingUserInbox(timer.at).some(r => r.seq === timer.seq));
  });

  it('rejects cancellation of an occurrence that fired after the Gateway list check', async (t) => {
    assert.ok(gw.bridge instanceof UnixKernelBridge);
    const { inboxSeq } = await kc.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { targetActorId: 'user', senderId: 'agent1', kind: 'message', payload: { body: 'race', when: '500ms every 1h' } },
    });
    const rows = kernelDb.raw.prepare("SELECT seq, delivered_at, drained_at FROM inbox WHERE json_extract(payload, '$.body') = 'race' ORDER BY seq");
    const send = gw.bridge.cancelInboxTimer.bind(gw.bridge);
    t.mock.method(gw.bridge, 'cancelInboxTimer', async (seq: number) => {
      // Delay just the bridge hop until the real timer commits its successor.
      await waitFor(() => rows.all().length === 2);
      return send(seq);
    }, { times: 1 });
    assert.equal(await cancel(`inbox:${inboxSeq}`), 409);
    const [fired, next] = rows.all();
    assert.ok(fired.delivered_at && next);
    assert.equal(fired.drained_at, null);
    assert.ok(gw.store.listPendingUserInbox().some(r => r.seq === inboxSeq));
    assert.equal(await cancel(`inbox:${next.seq}`), 200);
    assert.ok(rows.all()[1].drained_at);
  });

  it('fences outbound reads and cancellation at the deadline before the timer write', async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const { inboxSeq } = await kc.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { targetActorId: 'user', senderId: 'agent1', kind: 'message', payload: { when: '1h every 1h' } },
    });
    const bridge = gw.bridge;
    assert.ok(bridge instanceof UnixKernelBridge);
    const send = bridge.cancelInboxTimer.bind(bridge);
    t.mock.method(bridge, 'cancelInboxTimer', (seq: number) => {
      now += 3_600_000;
      return send(seq);
    }, { times: 1 });
    assert.equal(await cancel(`inbox:${inboxSeq}`), 409);
    assert.ok(!gw.store.listPendingUserInbox().some(r => r.seq === inboxSeq));
    const row = kernelDb.raw.prepare('SELECT delivered_at, drained_at FROM inbox WHERE seq = ?').get(inboxSeq);
    assert.equal(row?.delivered_at, null);
    assert.equal(row?.drained_at, null);
  });

  it('preserves the conditional schedule and multiline user body alongside the preview', async () => {
    const when = 'if load5>=0 for 1m timeout 1h';
    const body = '检查发布\n甲项目';
    const { inboxSeq } = await kc.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { targetActorId: 'user', senderId: 'agent1', kind: 'message', payload: { body, when } },
    });
    const timer = (await fetchTimers(baseUrl)).body.timers.find(t => t.seq === inboxSeq);
    assert.ok(timer);
    assert.equal(timer.text, '检查发布');
    assert.partialDeepStrictEqual(timer.payload, { body, _schedule: { kind: 'conditional', raw: when, condition: { timeoutAt: timer.at } } });
    assert.equal(await cancel(timer.id), 200);
  });
});
