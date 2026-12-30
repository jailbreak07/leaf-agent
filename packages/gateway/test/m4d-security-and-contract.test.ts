import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
} from '../../kernel/src/index.ts';
import { FeishuAdapter, feishuControlPlugin } from '../../adapter-feishu/src/index.ts';
import { scrubLiveLeafEnv } from '../../platform/src/index.ts';
import {
  GatewayServer,
  loadGatewayConfig,
  startGateway,
} from '../src/index.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('M4-D Gateway Security, Feishu, Console Contract & Symlink Regressions', () => {
  it('A-F2 + B-F14: blocks editor PUT approval forgery (403), forces requireAuth on 0.0.0.0/editorToken (401), and ignores malformed cookies (no 502)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-m4d-auth-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();

    try {
      // 1. Config defaults requireAuth = true for non-loopback host or editorToken/authPassphrase
      const cfgNonLoopback = loadGatewayConfig({ host: '0.0.0.0' }, {});
      assert.equal(cfgNonLoopback.requireAuth, true);
      const cfgEditorOnly = loadGatewayConfig({ host: '127.0.0.1', editorToken: 'ed-only' }, {});
      assert.equal(cfgEditorOnly.requireAuth, true);
      const cfgEnvHost = loadGatewayConfig({}, { LEAF_GATEWAY_HOST: '0.0.0.0' });
      assert.equal(cfgEnvHost.requireAuth, true);
      const cfgEnvEditor = loadGatewayConfig({}, { LEAF_EDITOR_TOKEN: 'ed-env' });
      assert.equal(cfgEnvEditor.requireAuth, true);
      const cfgLoopbackOpen = loadGatewayConfig({ host: '127.0.0.1' }, {});
      assert.equal(cfgLoopbackOpen.requireAuth, false);

      // 2. Start gateway with editorToken + authPassphrase on 0.0.0.0 without explicit requireAuth
      const gw = await startGateway({
        host: '0.0.0.0',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        settingsPath: path.join(tmp, 'settings.json'),
        socketPath: sock,
        authPassphrase: 'owner-secret',
        editorToken: 'editor-secret',
        env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmp },
      });
      const baseUrl = `http://127.0.0.1:${gw.address().port}`;

      try {
        // Editor cannot create an owner-assigned issue (403)
        const editorCreateOwnerRes = await fetch(`${baseUrl}/api/issues`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer editor-secret',
          },
          body: JSON.stringify({ title: 'Sneak owner issue', assignee: 'user' }),
        });
        assert.equal(editorCreateOwnerRes.status, 403);

        // Seed owner-assigned issue as Owner
        const createRes = await fetch(`${baseUrl}/api/issues`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer owner-secret',
          },
          body: JSON.stringify({ title: 'Prod deploy approval', created_by: 'user', status: 'doing' }),
        });
        assert.equal(createRes.status, 201);
        const created = (await createRes.json()) as { issue: { id: string } };
        const issueId = created.issue.id;

        // Retired business-approval route /approve returns 404
        const retiredApprove = await fetch(`${baseUrl}/api/issues/${issueId}/approve`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer owner-secret',
          },
          body: '{}',
        });
        assert.equal(retiredApprove.status, 404);

        // Anonymous request (no header/cookie) must get 401 on protected issue PUT, never local 200
        const unauthPut = await fetch(`${baseUrl}/api/issues/${issueId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'done' }),
        });
        assert.equal(unauthPut.status, 401);

        // Editor PUT trying to close an owner-assigned issue -> 403
        const editorClosePut = await fetch(`${baseUrl}/api/issues/${issueId}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer editor-secret',
          },
          body: JSON.stringify({ status: 'done' }),
        });
        assert.equal(editorClosePut.status, 403);

        // Editor POST /close on owner-assigned issue -> 403
        const editorCloseVerb = await fetch(`${baseUrl}/api/issues/${issueId}/close`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer editor-secret',
          },
          body: '{}',
        });
        assert.equal(editorCloseVerb.status, 403);

        // Verify issue was NOT mutated
        const detailRes = await fetch(`${baseUrl}/api/issues/${issueId}`, {
          headers: { Authorization: 'Bearer owner-secret' },
        });
        const detail = (await detailRes.json()) as {
          issue: { status: string; meta: Record<string, unknown> };
        };
        assert.equal(detail.issue.status, 'doing');

        // B-F14: Malformed cookie percent-encoding must NOT throw URIError / return 502
        const malformedCookieRes = await fetch(`${baseUrl}/api/issues`, {
          headers: { Cookie: 'leaf_session=%E0%A4%A' },
        });
        assert.equal(malformedCookieRes.status, 401);
        assert.notEqual(malformedCookieRes.status, 502);

        // Owner can close owner-assigned issue
        const ownerClose = await fetch(`${baseUrl}/api/issues/${issueId}/close`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer owner-secret',
          },
          body: JSON.stringify({ reason: 'done', result: 'approved by owner' }),
        });
        assert.equal(ownerClose.status, 200);
      } finally {
        await gw.close();
      }
    } finally {
      await kernel.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('A-F6 + B-F14: Feishu fail-closed without credentials, encrypted url_verification without signature, and 503 reminder retry', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-m4d-feishu-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    const kc = new KernelClient(sock);
    await kc.connect();

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      settingsPath: path.join(tmp, 'settings.json'),
      socketPath: sock,
      plugins: [{ plugin: feishuControlPlugin, config: { appId: 'cli_test_app', appSecret: 'cli_test_secret' } }],
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmp },
    });

    try {
      const baseUrl = gw.address().url;

      // 1. Fail-closed when neither encryptKey nor verificationToken is configured
      const spoofRes = await fetch(`${baseUrl}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          header: { event_id: 'ev-spoof-1', event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_id: { open_id: 'ou_attacker' } },
            message: {
              message_id: 'om_spoof_1',
              chat_id: 'oc_1',
              message_type: 'text',
              content: JSON.stringify({ text: 'SPOOFED_OWNER_CMD' }),
            },
          },
        }),
      });
      assert.ok(spoofRes.status === 401 || spoofRes.status === 503);
      const spoofedRows = (
        db.raw
          .prepare(
            `SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'root' AND payload LIKE '%SPOOFED_OWNER_CMD%'`,
          )
          .get() as { c: number }
      ).c;
      assert.equal(spoofedRows, 0);

      // 2. Encrypted url_verification without X-Lark-Signature headers -> 200 { challenge }
      const encryptKey = 'my-feishu-encrypt-key';
      const key = crypto.createHash('sha256').update(encryptKey, 'utf8').digest();
      const encryptPayload = (obj: unknown) => {
        const iv = crypto.randomBytes(16);
        const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
        return Buffer.concat([
          iv,
          cipher.update(JSON.stringify(obj), 'utf8'),
          cipher.final(),
        ]).toString('base64');
      };

      const encAdapter = new FeishuAdapter({
        appId: 'cli_a',
        appSecret: 'cli_b',
        encryptKey,
        verificationToken: 'vtok_123',
      });

      const encryptedChallenge = encryptPayload({
        challenge: 'chal_123',
        token: 'vtok_123',
        type: 'url_verification',
      });
      const challengeRes = await encAdapter.handleWebhook(
        {},
        JSON.stringify({ encrypt: encryptedChallenge }),
      );
      assert.equal(challengeRes.status, 200);
      assert.equal(challengeRes.body.challenge, 'chal_123');

      // Encrypted non-challenge event without X-Lark-Signature must still be rejected (401)
      const encryptedEvent = encryptPayload({
        header: { event_id: 'ev-nosig', event_type: 'im.message.receive_v1', token: 'vtok_123' },
        event: { message: { message_id: 'om_nosig', content: '{"text":"hi"}' } },
      });
      const nosigRes = await encAdapter.handleWebhook(
        {},
        JSON.stringify({ encrypt: encryptedEvent }),
      );
      assert.equal(nosigRes.status, 401);
      assert.equal(nosigRes.code, 'MISSING_SIGNATURE');

      // 3. Reminder push transient 503 retry
      let cardAttempts = 0;
      const flakyFetch: typeof fetch = async (url) => {
        if (String(url).includes('tenant_access_token')) {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }),
            { status: 200 },
          );
        }
        cardAttempts += 1;
        if (cardAttempts === 1) {
          return new Response(JSON.stringify({ code: 500, msg: '503' }), { status: 503 });
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_ok' } }), {
          status: 200,
        });
      };

      const remindAdapter = new FeishuAdapter({
        appId: 'cli_a',
        appSecret: 'cli_b',
        defaultChatId: 'oc_owner',
        syncPollMs: 60_000,
        fetchImpl: flakyFetch,
      });
      await remindAdapter.start({ resolveRoute: async () => ({ targetActorId: 'agent1' }), onInbound: async () => ({ inboxSeq: 1, syncSeq: 1 }) });
      remindAdapter.attachSyncWatcher(gw.store);

      await kc.request({
        op: 'issue.create',
        issue: { id: 'I99', num: 99, title: 'Need Owner', ownerSignal: 'needs_decision' },
      });
      const pushedAttempt1 = await remindAdapter.pollSyncOnce();
      const pushedAttempt2 = await remindAdapter.pollSyncOnce();
      const pushedAttempt3 = await remindAdapter.pollSyncOnce();

      assert.equal(pushedAttempt1, 0);
      assert.equal(pushedAttempt2, 1);
      assert.equal(pushedAttempt3, 0);
      await remindAdapter.stop();
    } finally {
      await gw.close();
      await kc.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('B-F13: checks documented routes, pinned notes, timers and concurrent issue creation', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-m4d-contract-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const distDir = path.join(tmp, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html><body>console</body></html>');

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    const kc = new KernelClient(sock);
    await kc.connect();

    await kc.request({
      op: 'actor.upsert',
      actor: { id: 'agent1', kind: 'worker', name: 'agent1' },
    });
    await kc.request({
      op: 'issue.create',
      issue: { id: 'I1', num: 1, title: 'Seed issue' },
    });
    await kc.request({
      op: 'note.create',
      note: { id: 'note1', actorId: 'agent1', content: 'real note', sources: ['I1'], systemPin: true },
    });
    await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'agent1',
        senderId: 'agent1',
        kind: 'alarm',
        deliverAt: Date.now() + 600_000,
        payload: { text: 'later' },
      },
    });
    await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'reply',
        payload: { text: 'reply' },
      },
    });

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      settingsPath: path.join(tmp, 'settings.json'),
      socketPath: sock,
      consoleDistDir: distDir,
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmp },
    });

    try {
      const baseUrl = gw.address().url;

      // 1. Check the numbered routes from docs/console-api-contract.md.
      const md = fs.readFileSync(path.join(REPO_ROOT, 'docs/console-api-contract.md'), 'utf8');
      const routeLines = [
        ...md.matchAll(/^\|\s*(\d+)\s*\|\s*`(GET|POST|PUT|PATCH|DELETE|HEAD|WS)`\s*\|\s*`([^`]+)`/gm),
      ];
      const numberedRows = md.match(/^\|\s*\d+\s*\|/gm) ?? [];
      assert.ok(numberedRows.length > 0);
      assert.equal(routeLines.length, numberedRows.length, 'Every numbered route must have a recognized method');
      routeLines.forEach(([, num], i) => assert.equal(Number(num), i + 1));

      // Retired example-console legacy routes (0 callers in console-vnext / Feishu / active contracts)
      const RETIRED_LEGACY_ROUTES = new Set([
        'GET /api/chains',
        'POST /api/ultra',
        'POST /api/overview/shutdown',
        'GET /api/graph',
        'GET /api/owner-keys',
        'POST /api/owner-keys/challenge',
        'POST /api/owner-keys',
        'POST /api/owner-keys/:id/revoke',
        'POST /api/model-outage/simulate',
        'GET /api/agents/:agent/text',
        'GET /api/agents/:agent/draft',
        'GET /api/agents/:agent/chain',
        'POST /api/agents/:agent/chain',
        'GET /api/dev/agents/:agent/:what(trail\\|brief\\|requests)',
        'GET /api/dev/agents/:agent/changes/:session',
        'GET /api/dev/agents/:agent/requests/:request',
        'GET /api/renew',
        'POST /api/renew',
        'POST /api/memory/changes/:seq(\\d+)/undo',
        'GET /api/captures',
        'POST /api/captures',
        'GET /api/captures/:note(note\\d+)',
        'POST /api/captures/:note(note\\d+)/:verb(link\\|unlink\\|archive\\|restore\\|remember)',
        'POST /api/overview/reset',
        'POST /api/reminders/:id/move',
        'POST /api/reminders/:id/cancel',
        'POST /api/reminders/:id/ack',
        'POST /api/timers/:id/pause',
        'POST /api/timers/:id/resume',
        'GET /api/ultra/:id',
        'GET /api/magpie',
        'GET /api/dream',
        'POST /api/read',
        'POST /api/page-usage',
        'POST /api/diag',
        'GET /api/write-budget',
        'POST /api/handover/vnc/start',
        'POST /api/handover/vnc/stop',
        'GET /api/handover/vnc/:file(.*)',
        'POST /api/credentials/:provider/:verb(check\\|set\\|import)',
        'POST /api/issues/:id/challenge/:verb(approve\\|reject)',
        // retired routes (0 frontend/console callers)
        'GET /api/overview',
        'POST /api/overview/refresh',
        'GET /api/usage/:id',
        'GET /api/model-outage',
        'GET /api/live/tide',
        'GET /api/ultra',
        'GET /api/memory',
        'PUT /api/memory/:path',
        'POST /api/memory/:path/drop',
        // retired route (approvals retired)
        'GET /api/approvals',
        // retired routes (0 production callers)
        'GET /api/skills',
        'GET /api/skills/:skill',
        'GET /api/skills/:skill/file',
        'GET /next',
        'GET /next/',
        'GET /api/agents/done',
        'GET /api/agents/:actorId/model',
        'GET /api/agents/:actorId/rounds/:round',
        'POST /api/agents/:actorId/interrupt-subtree',
        'GET /api/ledger',
        'GET /api/ledger/:id/spenders',
        'GET /api/model-picks',
        'GET /api/commands',
        'GET /api/commands/:id',
        'GET /api/targets',
        'GET /api/replies',
        'GET /api/replies/unseen',
        'POST /api/replies/:id/seen',
        'GET /api/debug/memory',
        'GET /api/feed/stream',
      ]);

      const missing404: string[] = [];
      for (const [, num, method, rawPath] of routeLines) {
        assert.ok(!RETIRED_LEGACY_ROUTES.has(`${method} ${rawPath}`), `Retired route in contract: ${method} ${rawPath}`);
        if (method === 'WS') continue;
        const p = rawPath
          .replace(/:\w+\(([^)]+)\)/g, (_m, alts: string) => {
            const parts = alts.split(/\\?\|/);
            // D5 retired business-approval issue verbs (approve|reject); probe active verb `say`
            return parts.find((v) => v !== 'approve' && v !== 'reject') ?? parts[0];
          })
          .replace(':file', 'app.js')
          .replace(':actorId', method === 'GET' ? 'agent1' : 'agent-probe')
          .replace(':agent', 'agent1')
          .replace(':timerId', 'inbox:999999')
          .replace(':encodedPath', 'plan.md')
          .replace(':version', '1')
          .replace(':jobId', 'job1')
          .replace(':nodeId', 'node1')
          .replace(':slotId', 'slot1')
          .replace(':message', 'msg1')
          .replace(':index', '0')
          .replace(':blob', 'blob1')
          .replace(':channel', 'feishu')
          .replace(':sha256', '0'.repeat(64))
          .replace(':provider', 'openai')
          .replace(':cap', 'cap1')
          .replace(':path', 'README.md')
          .replace(
            ':id',
            rawPath.includes('/inbox/')
              ? '999999'
              : rawPath.includes('/issues/')
                ? (method === 'DELETE' ? 'I999999' : 'I1')
                : rawPath.includes('/agents/')
                  ? 'agent1'
                  : '1',
          );
        if (method === 'WS' || p.endsWith('/stream')) continue;

        const res = await fetch(`${baseUrl}${p}`, {
          method,
          ...(['GET', 'HEAD', 'DELETE'].includes(method) ? {} : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 't', text: 'hi', key: 'k', value: 'v' }),
          }),
          redirect: 'manual',
        });
        if (res.status === 404) {
          const b = (await res.json().catch(() => ({}))) as {
            code?: string;
            error?: string;
          };
          if (b?.code === 'NOT_FOUND' && String(b?.error || '').startsWith('No route for ')) {
            missing404.push(`${num}:${method} ${rawPath} (probed ${p})`);
          }
        }
      }
      assert.deepEqual(missing404, []);

      // 2. Check retired routes and the live pin and timer queries.
      for (const path of [
        'memory',
        'agents/done',
        'agents/agent1/model',
        'agents/agent1/rounds/1',
        'ledger',
        'ledger/agent1/spenders',
        'model-picks',
        'commands',
        'commands/cmd1',
        'targets',
        'replies',
        'replies/unseen',
        'debug/memory',
        'feed/stream',
      ]) {
        assert.equal((await fetch(`${baseUrl}/api/${path}`)).status, 404, path);
      }
      assert.equal(
        (await fetch(`${baseUrl}/api/replies/inbox:1/seen`, { method: 'POST' })).status,
        404,
        'POST /api/replies/:id/seen',
      );
      for (const path of ['/next', '/next/']) {
        for (const method of ['GET', 'HEAD']) {
          const res = await fetch(baseUrl + path, { method, redirect: 'manual' });
          assert.equal(res.headers.get('location'), null, path);
        }
      }

      for (const suffix of ['', '?systemPin=false', '?limit=10']) {
        assert.equal((await fetch(`${baseUrl}/api/notes${suffix}`)).status, 400);
      }
      const notesResp = (await (await fetch(`${baseUrl}/api/notes?systemPin=true`)).json()) as {
        notes: Array<{ id: string }>;
      };
      assert.ok(notesResp.notes.length >= 1);
      assert.ok(notesResp.notes.some((n) => n.id === 'note1'));

      const timersResp = (await (await fetch(`${baseUrl}/api/timers`)).json()) as {
        timers: Array<{ id: string }>;
      };
      assert.ok(timersResp.timers.length >= 1);

      // 3. Concurrent POST /api/issues -> all 201 with unique IDs
      const [cA, cB, cC] = await Promise.all([
        fetch(`${baseUrl}/api/issues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Concurrent A' }),
        }),
        fetch(`${baseUrl}/api/issues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Concurrent B' }),
        }),
        fetch(`${baseUrl}/api/issues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Concurrent C' }),
        }),
      ]);
      assert.deepEqual([cA.status, cB.status, cC.status].sort(), [201, 201, 201]);
      const ids = new Set([
        ((await cA.json()) as { issue: { id: string } }).issue.id,
        ((await cB.json()) as { issue: { id: string } }).issue.id,
        ((await cC.json()) as { issue: { id: string } }).issue.id,
      ]);
      assert.equal(ids.size, 3);
    } finally {
      await gw.close();
      await kc.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('C-F10: packages/gateway/src/index.ts starts normally when invoked via symlinked path', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-m4d-symlink-'));
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, 'state.db');
    const db = openKernelDb(dbPath);
    db.close();

    const symlinkDir = path.join(tmp, 'current');
    fs.symlinkSync(REPO_ROOT, symlinkDir);
    const entryViaSymlink = path.join(symlinkDir, 'packages/gateway/src/index.ts');

    try {
      const startedLine = await new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['--conditions=@leaf/source', entryViaSymlink], {
          env: {
            ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']),
            LEAF_DATA_DIR: dataDir,
            LEAF_STATE_DB: dbPath,
            LEAF_GATEWAY_HOST: '127.0.0.1',
            LEAF_GATEWAY_PORT: '0',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`Timed out waiting for gateway.started; stdout=${stdout} stderr=${stderr}`));
        }, 15_000);

        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          if (stdout.includes('"gateway.started"')) {
            clearTimeout(timer);
            child.kill('SIGTERM');
            resolve(stdout.trim());
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.on('exit', (code) => {
          if (!stdout.includes('"gateway.started"')) {
            clearTimeout(timer);
            reject(
              new Error(
                `Gateway exited before starting (code=${code}); stdout=${stdout} stderr=${stderr}`,
              ),
            );
          }
        });
      });

      assert.ok(startedLine.includes('"gateway.started"'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F2-1: blocks 2-step editor bypass on owner-governed issues (assignee_id, status)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-f2-1-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      settingsPath: path.join(tmp, 'settings.json'),
      socketPath: sock,
      authPassphrase: 'owner-secret',
      editorToken: 'editor-secret',
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmp },
    });

    try {
      const baseUrl = gw.address().url;

      // 1. Owner creates an owner-assigned issue (created_by = 'user')
      const ownerCreate = await fetch(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer owner-secret',
        },
        body: JSON.stringify({
          title: 'Release owner gate',
          assignee_id: 'root', created_by: 'user',
          status: 'doing',
        }),
      });
      assert.equal(ownerCreate.status, 201);
      const issueId = ((await ownerCreate.json()) as { issue: { id: string } }).issue.id;

      // 3. Editor attempts step 1 of 2-request bypass: clear assignee_id / assignee / status / protected meta
      for (const payload of [
        { assignee_id: null },
        { assignee: null },
        { assignee_id: 'bot' },
        { status: 'done' },
        { status: 'todo' },
      ]) {
        const res = await fetch(`${baseUrl}/api/issues/${issueId}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer editor-secret',
          },
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 403, `Expected 403 for payload ${JSON.stringify(payload)}`);
        assert.equal(((await res.json()) as { code: string }).code, 'FORBIDDEN');
      }

      // Verify issue state is untouched
      const detail = (await (
        await fetch(`${baseUrl}/api/issues/${issueId}`, {
          headers: { Authorization: 'Bearer owner-secret' },
        })
      ).json()) as {
        issue: { status: string; assignee_id: string | null; meta: Record<string, unknown> };
      };
      assert.equal(detail.issue.status, 'doing');
      assert.equal(detail.issue.assignee_id, 'root');

      // 4. Owner can still modify assignee_id and status
      const ownerPut = await fetch(`${baseUrl}/api/issues/${issueId}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer owner-secret',
        },
        body: JSON.stringify({
          assignee_id: null,
          status: 'done',
        }),
      });
      assert.equal(ownerPut.status, 200);
    } finally {
      await gw.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F2-2: tryServeConsoleStatic rejects symlinks escaping consoleDistDir with 403', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-f2-2-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const distDir = path.join(tmp, 'dist');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(distDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(distDir, 'index.html'), '<html>ok</html>', 'utf8');
    const secretFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(secretFile, 'TOP_SECRET_DATA', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'index.html'), '<html>OUTSIDE_INDEX</html>', 'utf8');

    fs.symlinkSync(secretFile, path.join(distDir, 'leak.txt'));
    fs.symlinkSync(outsideDir, path.join(distDir, 'extdir'));

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      settingsPath: path.join(tmp, 'settings.json'),
      socketPath: sock,
      consoleDistDir: distDir,
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmp },
    });

    try {
      const baseUrl = gw.address().url;

      const okRes = await fetch(`${baseUrl}/index.html`);
      assert.equal(okRes.status, 200);
      assert.equal(await okRes.text(), '<html>ok</html>');

      const leakRes = await fetch(`${baseUrl}/leak.txt`);
      assert.equal(leakRes.status, 403);
      const leakBody = (await leakRes.json()) as { code: string };
      assert.equal(leakBody.code, 'FORBIDDEN');

      const dirLeakRes = await fetch(`${baseUrl}/extdir`);
      assert.equal(dirLeakRes.status, 403);

      const dirFileLeakRes = await fetch(`${baseUrl}/extdir/index.html`);
      assert.equal(dirFileLeakRes.status, 403);
    } finally {
      await gw.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F2-3: isLoopbackHost strictly matches valid IPv4 loopback, localhost, and ::1 only', () => {
    // Non-IP / spoofed hostnames must default requireAuth = true
    assert.equal(loadGatewayConfig({ host: '127.evil.example' }, {}).requireAuth, true);
    assert.equal(loadGatewayConfig({ host: '127.0.0.256' }, {}).requireAuth, true);
    assert.equal(loadGatewayConfig({ host: '127.1' }, {}).requireAuth, true);
    assert.equal(loadGatewayConfig({ host: '127.0.0.1.evil.test' }, {}).requireAuth, true);
    assert.equal(loadGatewayConfig({ host: '0.0.0.0' }, {}).requireAuth, true);

    // Valid loopback hosts default requireAuth = false when no credentials configured
    assert.equal(loadGatewayConfig({ host: '127.0.0.1' }, {}).requireAuth, false);
    assert.equal(loadGatewayConfig({ host: '127.255.255.254' }, {}).requireAuth, false);
    assert.equal(loadGatewayConfig({ host: 'localhost' }, {}).requireAuth, false);
    assert.equal(loadGatewayConfig({ host: '::1' }, {}).requireAuth, false);
    assert.equal(loadGatewayConfig({ host: '[::1]' }, {}).requireAuth, false);
  });

  it('F2-4 + F2-5: rejects malformed record encoding, invalid issue field types, non-object decrypted Feishu payloads with 400, and recursively strips nested sources', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-f2-4-5-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      settingsPath: path.join(tmp, 'settings.json'),
      socketPath: sock,
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmp },
    });

    try {
      const baseUrl = gw.address().url;

      // F2-4a: GET /api/record/:name malformed percent-encoding -> 400 BAD_REQUEST (never 502)
      const badRecRes = await fetch(`${baseUrl}/api/record/%E0%A4%A`);
      assert.equal(badRecRes.status, 400);
      assert.equal(((await badRecRes.json()) as { code: string }).code, 'BAD_REQUEST');

      // F2-4b: POST /api/issues invalid field types -> 400 BAD_REQUEST (never 502)
      for (const badPayload of [
        { title: 'ok', assignee_id: { bad: 1 } },
        { title: 'ok', parent_id: ['bad'] },
        { title: 'ok', body: { bad: 1 } },
        { title: 'ok', status: 123 },
        { title: 'ok', stage: { bad: 1 } },
        { title: 'ok', priority: 'high' },
        { title: 'ok', meta: ['not-object'] },
        { title: 'ok', blockedBy: [123] },
      ]) {
        const res = await fetch(`${baseUrl}/api/issues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(badPayload),
        });
        assert.equal(res.status, 400, `Expected 400 on POST for ${JSON.stringify(badPayload)}`);
        assert.equal(((await res.json()) as { code: string }).code, 'BAD_REQUEST');
      }

      // F2-5a: POST /api/issues recursively strips nested sources inside objects and arrays
      const createRes = await fetch(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Nested sources test',
          meta: {
            sources: ['top'],
            progress: { note: 'keep-me', sources: ['nested-obj'] },
            items: [{ id: 1, sources: ['nested-arr'] }],
          },
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as {
        issue: { id: string; meta: Record<string, unknown> };
      };
      const issueId = created.issue.id;
      assert.equal(created.issue.meta.sources, undefined);
      assert.deepEqual(created.issue.meta.progress, { note: 'keep-me' });
      assert.deepEqual(created.issue.meta.items, [{ id: 1 }]);

      // Verify raw SQLite meta column contains no "sources" key
      const rowAfterPost = db.raw
        .prepare('SELECT meta FROM issues WHERE id = ?')
        .get(issueId) as { meta: string };
      assert.equal(rowAfterPost.meta.includes('"sources"'), false);

      // F2-4c: PUT /api/issues/:id invalid field types -> 400 BAD_REQUEST (never 502)
      for (const badPayload of [
        { assignee_id: { bad: 1 } },
        { title: { bad: 1 } },
        { body: 123 },
        { status: ['closed'] },
        { stage: 42 },
        { parent_id: { bad: 1 } },
        { addBlockedBy: 'not-an-array' },
        { removeBlockedBy: [null] },
      ]) {
        const res = await fetch(`${baseUrl}/api/issues/${issueId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(badPayload),
        });
        assert.equal(res.status, 400, `Expected 400 on PUT for ${JSON.stringify(badPayload)}`);
        assert.equal(((await res.json()) as { code: string }).code, 'BAD_REQUEST');
      }

      // F2-5b: PUT /api/issues/:id recursively strips nested sources
      const putRes = await fetch(`${baseUrl}/api/issues/${issueId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meta: {
            deep: { nested: { keep: true, sources: ['put-nested'] } },
          },
        }),
      });
      assert.equal(putRes.status, 200);
      const rowAfterPut = db.raw
        .prepare('SELECT meta FROM issues WHERE id = ?')
        .get(issueId) as { meta: string };
      assert.equal(rowAfterPut.meta.includes('"sources"'), false);
      const parsedMeta = JSON.parse(rowAfterPut.meta) as {
        deep: { nested: { keep: boolean; sources?: unknown } };
      };
      assert.equal(parsedMeta.deep.nested.keep, true);
      assert.equal(parsedMeta.deep.nested.sources, undefined);

      // F2-4d: FeishuAdapter.handleWebhook rejects non-object decrypted JSON (null / primitive / array) with 400 BAD_REQUEST
      const encryptKey = 'feishu-f2-4-key';
      const key = crypto.createHash('sha256').update(encryptKey, 'utf8').digest();
      const encryptJson = (val: unknown) => {
        const iv = crypto.randomBytes(16);
        const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
        return Buffer.concat([
          iv,
          cipher.update(JSON.stringify(val), 'utf8'),
          cipher.final(),
        ]).toString('base64');
      };
      const adapter = new FeishuAdapter({
        appId: 'cli_a',
        appSecret: 'cli_b',
        encryptKey,
        verificationToken: 'vtok',
      });

      for (const nonObject of [null, 'hello', 42, true, [1, 2, 3]]) {
        const res = await adapter.handleWebhook(
          {},
          JSON.stringify({ encrypt: encryptJson(nonObject) }),
        );
        assert.equal(
          res.status,
          400,
          `Expected 400 for decrypted Feishu payload ${JSON.stringify(nonObject)}`,
        );
        assert.equal(res.code, 'BAD_REQUEST');
      }
    } finally {
      await gw.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
