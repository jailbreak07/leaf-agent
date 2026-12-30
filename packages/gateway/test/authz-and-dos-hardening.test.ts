import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  GatewayAuth,
  computeCredentialCapBinding,
  computeCredentialSessionTokenId,
} from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { extractCookiePair, fetchJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function openRawSse(
  port: number,
  urlPath: string,
  headers: Record<string, string>,
): Promise<{ status: number; bodyText?: string; closedPromise: Promise<void>; destroy: () => void }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: 'GET',
        headers: { Accept: 'text/event-stream', ...headers },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const closedPromise = new Promise<void>((resClosed) => {
          res.once('end', () => resClosed());
          res.once('close', () => resClosed());
        });
        if (status !== 200) {
          const errChunks: Buffer[] = [];
          res.on('data', (c: Buffer) => errChunks.push(c));
          res.on('end', () => {
            resolve({
              status,
              bodyText: Buffer.concat(errChunks).toString('utf8'),
              closedPromise,
              destroy: () => req.destroy(),
            });
          });
          return;
        }
        let seenConnected = false;
        res.on('data', () => {
          if (!seenConnected) {
            seenConnected = true;
            resolve({
              status,
              closedPromise,
              destroy: () => req.destroy(),
            });
          }
        });
      },
    );
    req.once('error', reject);
    req.end();
  });
}

describe('Gateway AuthZ & Anti-DoS Hardening (F-01..F-05)', () => {
  it('F-01: editorToken hits never clear per-IP login failure counters and multi-header requests fail closed with 401', async (t) => {
    const ownerPass = 'i5205-owner-passphrase-secret';
    const editorTok = 'i5205-editor-token-secret';
    const stack = await startGatewayStack({
      prefix: 'leaf-i5205-f01-',
      gatewayOptions: {
        requireAuth: true,
        authPassphrase: ownerPass,
        editorToken: editorTok,
        trustProxy: 'loopback',
        env: {
          LEAF_LOGIN_MAX_FAILURES: '4',
          LEAF_LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
        },
      },
    });
    t.after(stack.cleanup);

    // 1. Multi-header stuffing on a single request (3 owner guesses + 1 valid editorToken) -> immediately 401 & records failure
    const multiHeaderIp = '198.51.100.11';
    const multiRes = await fetchJson(`${stack.baseUrl}/api/bootstrap`, {
      headers: {
        'X-Forwarded-For': multiHeaderIp,
        Authorization: 'Bearer wrong-owner-guess-1',
        'X-Leaf-Token': 'wrong-owner-guess-2',
        'X-Session-Key': 'wrong-owner-guess-3',
        'X-Token': editorTok,
      },
    });
    assert.equal(multiRes.status, 401, 'Multi-header request must be rejected with 401 even when X-Token is valid');

    // Multi-header stuffing of 4 distinct headers fills maxFailures=4 for multiHeaderIp -> next request is 429
    const afterStuffingLocked = await fetchJson(`${stack.baseUrl}/api/bootstrap`, {
      headers: {
        'X-Forwarded-For': multiHeaderIp,
        Authorization: `Bearer ${ownerPass}`,
      },
    });
    assert.equal(afterStuffingLocked.status, 429);

    // Even on a fresh IP when Authorization carries the real ownerPassphrase alongside another header, multi-header fails closed
    const multiWithOwner = await fetchJson(`${stack.baseUrl}/api/session`, {
      headers: {
        'X-Forwarded-For': '198.51.100.12',
        Authorization: `Bearer ${ownerPass}`,
        'X-Token': editorTok,
      },
    });
    assert.equal(multiWithOwner.status, 200);
    assert.equal(multiWithOwner.body.signedIn, false);
    assert.equal(multiWithOwner.body.role, 'anonymous');

    // 2. Interleaving valid editorToken logins (POST /api/session & Bearer header) NEVER resets the IP failure bucket
    const bruteIp = '198.51.100.22';
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const badPost = await fetchJson(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': bruteIp },
        body: JSON.stringify({ passphrase: `wrong-owner-${attempt}` }),
      });
      assert.equal(badPost.status, 401);

      // Interleave both POST /api/session editor login AND Bearer editorToken GET
      const edLogin = await fetchJson(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': bruteIp },
        body: JSON.stringify({ token: editorTok }),
      });
      assert.equal(edLogin.status, 200);

      const edBearer = await fetchJson(`${stack.baseUrl}/api/session`, {
        headers: { 'X-Forwarded-For': bruteIp, Authorization: `Bearer ${editorTok}` },
      });
      assert.equal(edBearer.status, 200);
      assert.equal(edBearer.body.role, 'editor');
    }

    // 4th wrong guess fills the sliding-window failure bucket (maxFailures = 4)
    const fourthWrong = await fetchJson(`${stack.baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': bruteIp },
      body: JSON.stringify({ passphrase: 'wrong-owner-4' }),
    });
    assert.equal(fourthWrong.status, 401);

    // 5th attempt from bruteIp is now 429 RATE_LIMITED on both POST /api/session and header auth
    const lockedPost = await fetchJson(`${stack.baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': bruteIp },
      body: JSON.stringify({ passphrase: ownerPass }),
    });
    assert.equal(lockedPost.status, 429);
    assert.equal(lockedPost.body.code, 'RATE_LIMITED');

    const lockedBearer = await fetchJson(`${stack.baseUrl}/api/bootstrap`, {
      headers: { 'X-Forwarded-For': bruteIp, Authorization: `Bearer ${ownerPass}` },
    });
    assert.equal(lockedBearer.status, 429);
    assert.equal(lockedBearer.body.code, 'RATE_LIMITED');

    // 3. Unit clock verification: failure window expires naturally after windowMs without manual clearing
    let clockMs = 1_800_000_000_000;
    const auth = new GatewayAuth(
      loadGatewayConfig({
        requireAuth: true,
        authPassphrase: ownerPass,
        editorToken: editorTok,
        trustProxy: false,
      }),
      { LEAF_LOGIN_MAX_FAILURES: '2', LEAF_LOGIN_RATE_LIMIT_WINDOW_MS: '10000' },
      { now: () => clockMs },
    );
    const makeReq = (authorization: string) =>
      ({
        headers: { authorization },
        socket: { remoteAddress: '203.0.113.55' },
      }) as unknown as http.IncomingMessage;

    assert.equal(auth.admit(makeReq('Bearer bad-1'), 'owner').ok, false);
    assert.equal(auth.admit(makeReq(`Bearer ${editorTok}`), 'read').ok, true);
    assert.equal(auth.admit(makeReq('Bearer bad-2'), 'owner').ok, false);
    const blocked = auth.admit(makeReq(`Bearer ${ownerPass}`), 'owner');
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.status, 429);

    clockMs += 10_001;
    const recovered = auth.admit(makeReq(`Bearer ${ownerPass}`), 'owner');
    assert.equal(recovered.ok, true);
  });

  it('F-02: blocks editor on /stop, /interrupt, and PATCH across workers/projects/timers, and rejects reserved/colliding PATCH names', async (t) => {
    const ownerPass = 'i5205-f02-owner';
    const editorTok = 'i5205-f02-editor';
    const stack = await startGatewayStack({
      prefix: 'leaf-i5205-f02-',
      seed: (db, paths) => {
        const now = Date.now();
        const ins = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        ins.run('agent1', 'root', 'Master', null, null, 'idle', 'gemini-4-neon', paths.tmpDir, 0, 0, now);
        ins.run('proj-alpha', 'worker', 'Alpha Project', 'agent1', 'proj-alpha', 'running', 'gemini-4-neon', paths.tmpDir, 0, 0, now);
        ins.run('worker-1', 'worker', 'Worker One', 'agent1', null, 'running', 'gemini-4-neon', paths.tmpDir, 0, 0, now);
        ins.run('worker-2', 'worker', 'Worker Two', 'agent1', null, 'idle', 'gemini-4-neon', paths.tmpDir, 0, 0, now);
        ins.run('cmd-cron1', 'worker', 'Hourly Check', 'agent1', null, 'idle', 'command', paths.tmpDir, 0, 0, now);
        ins.run('worker-dead', 'worker', 'Dead Worker', 'agent1', null, 'killed', 'gemini-4-neon', paths.tmpDir, 0, 0, now);
      },
      gatewayOptions: {
        requireAuth: true,
        authPassphrase: ownerPass,
        editorToken: editorTok,
      },
    });
    t.after(stack.cleanup);

    const editorHeaders = { Authorization: `Bearer ${editorTok}`, 'Content-Type': 'application/json' };
    const ownerHeaders = { Authorization: `Bearer ${ownerPass}`, 'Content-Type': 'application/json' };

    // 1. Editor is 403 FORBIDDEN on stop, interrupt, and PATCH for worker, project, and periodic timer command actors
    for (const actorId of ['worker-1', 'proj-alpha', 'cmd-cron1']) {
      for (const [method, suffix, body] of [
        ['POST', '/stop', { reason: 'editor-kill' }],
        ['POST', '/interrupt', { reason: 'editor-interrupt' }],
        ['PATCH', '', { name: 'Hijacked' }],
      ] as const) {
        const res = await fetchJson(`${stack.baseUrl}/api/agents/${actorId}${suffix}`, {
          method,
          headers: editorHeaders,
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 403, `Expected 403 for editor ${method} /api/agents/${actorId}${suffix}`);
        assert.equal(res.body.code, 'FORBIDDEN');
      }
    }

    // Confirm zero actors were killed or renamed (boot recovery leaves live seeded actors idle, never killed)
    assert.equal(stack.gateway.store.getAgent('worker-1')?.status, 'idle');
    assert.equal(stack.gateway.store.getAgent('worker-1')?.name, 'Worker One');
    assert.equal(stack.gateway.store.getAgent('proj-alpha')?.status, 'idle');
    assert.equal(stack.gateway.store.getAgent('proj-alpha')?.name, 'Alpha Project');
    assert.equal(stack.gateway.store.getAgent('cmd-cron1')?.status, 'idle');
    assert.equal(stack.gateway.store.getAgent('cmd-cron1')?.name, 'Hourly Check');

    // 2. Owner PATCH rejects reserved "root" (case-insensitive -> 400) and collisions with active actor IDs or root display name (409)
    for (const reserved of ['root', 'ROOT', '  Root  ']) {
      const res = await fetchJson(`${stack.baseUrl}/api/agents/worker-1`, {
        method: 'PATCH',
        headers: ownerHeaders,
        body: JSON.stringify({ name: reserved }),
      });
      assert.equal(res.status, 400, `Expected 400 for reserved name ${JSON.stringify(reserved)}`);
    }

    for (const colliding of ['agent1', 'AGENT1', 'Master', 'master', 'worker-2', 'proj-alpha', 'cmd-cron1']) {
      const res = await fetchJson(`${stack.baseUrl}/api/agents/worker-1`, {
        method: 'PATCH',
        headers: ownerHeaders,
        body: JSON.stringify({ name: colliding }),
      });
      assert.equal(res.status, 409, `Expected 409 CONFLICT for colliding name ${JSON.stringify(colliding)}`);
      assert.equal(res.body.code, 'CONFLICT');
    }

    // Naming after an already-killed terminal actor ID or distinct display name succeeds for Owner
    const okDeadName = await fetchJson(`${stack.baseUrl}/api/agents/worker-1`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ name: 'worker-dead' }),
    });
    assert.equal(okDeadName.status, 200);

    const okNormalName = await fetchJson(`${stack.baseUrl}/api/agents/worker-1`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ name: 'Worker One Updated' }),
    });
    assert.equal(okNormalName.status, 200);
    assert.equal(stack.gateway.store.getAgent('worker-1')?.name, 'Worker One Updated');
  });

  it('F-03: gates upload DELETE on owner and enforces global upload concurrency gate + stream idle timeout', async (t) => {
    const ownerPass = 'i5205-f03-owner';
    const editorTok = 'i5205-f03-editor';
    const env: NodeJS.ProcessEnv = {
      LEAF_UPLOAD_MAX_CONCURRENCY: '2',
      LEAF_UPLOAD_STREAM_IDLE_TIMEOUT_MS: '100',
    };
    const stack = await startGatewayStack({
      prefix: 'leaf-i5205-f03-',
      gatewayOptions: {
        requireAuth: true,
        authPassphrase: ownerPass,
        editorToken: editorTok,
        env,
      },
    });
    t.after(stack.cleanup);

    const ownerAuth = { Authorization: `Bearer ${ownerPass}` };
    const editorAuth = { Authorization: `Bearer ${editorTok}` };

    // Upload an active file and an image
    const activeFile = await fetchJson<{ id: string }>(`${stack.baseUrl}/api/files`, {
      method: 'POST',
      headers: { ...editorAuth, 'Content-Type': 'text/plain', 'X-File-Name': 'active.txt' },
      body: 'active-attachment-content',
    });
    assert.equal(activeFile.status, 200);

    const activeImg = await fetchJson<{ blob: string }>(`${stack.baseUrl}/api/images`, {
      method: 'POST',
      headers: { ...ownerAuth, 'Content-Type': 'image/png' },
      body: PNG_BYTES,
    });
    assert.equal(activeImg.status, 200);

    // 1. Retired DELETE /api/files/:id and DELETE /api/images/:blob return 404
    const editorDelFile = await fetchJson(`${stack.baseUrl}/api/files/${activeFile.body.id}`, {
      method: 'DELETE',
      headers: editorAuth,
    });
    assert.equal(editorDelFile.status, 404);

    const editorDelImg = await fetchJson(`${stack.baseUrl}/api/images/${activeImg.body.blob}`, {
      method: 'DELETE',
      headers: editorAuth,
    });
    assert.equal(editorDelImg.status, 404);

    assert.equal((await fetch(`${stack.baseUrl}/api/files/${activeFile.body.id}`, { headers: ownerAuth })).status, 200);
    assert.equal((await fetch(`${stack.baseUrl}/api/images/${activeImg.body.blob}`, { headers: ownerAuth })).status, 200);

    // 2. Global bounded upload concurrency gate (LEAF_UPLOAD_MAX_CONCURRENCY = 2) + stream idle timeout (100ms)
    const openSlowUpload = () => {
      let reqRef!: http.ClientRequest;
      const connected = Promise.withResolvers<void>();
      const responsePromise = new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        reqRef = http.request(
          {
            host: '127.0.0.1',
            port: stack.port,
            path: '/api/files',
            method: 'POST',
            headers: {
              ...editorAuth,
              'Content-Type': 'application/octet-stream',
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              const raw = Buffer.concat(chunks).toString('utf8');
              resolve({ status: res.statusCode ?? 0, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
            });
          },
        );
        reqRef.on('error', reject);
        reqRef.write(Buffer.from('partial-chunk'), () => connected.resolve());
      });
      return { req: reqRef, connected: connected.promise, responsePromise };
    };

    const slow1 = openSlowUpload();
    const slow2 = openSlowUpload();
    await Promise.all([slow1.connected, slow2.connected]);
    // Brief yield to ensure Gateway has accepted both streams into readUpload
    await new Promise((r) => setTimeout(r, 20));

    // 3rd concurrent upload fast-fails immediately with 429 UPLOAD_CONCURRENCY_LIMIT
    const thirdOverflow = await fetchJson(`${stack.baseUrl}/api/files`, {
      method: 'POST',
      headers: { ...ownerAuth, 'Content-Type': 'text/plain' },
      body: 'rejected-when-gate-saturated',
    });
    assert.equal(thirdOverflow.status, 429);
    assert.equal(thirdOverflow.body.code, 'UPLOAD_CONCURRENCY_LIMIT');

    // Leave slow1 & slow2 stalled past 100ms idle timeout -> both abort with 408 UPLOAD_TIMEOUT and release slots
    const [res1, res2] = await Promise.all([slow1.responsePromise, slow2.responsePromise]);
    slow1.req.destroy();
    slow2.req.destroy();
    assert.equal(res1.status, 408);
    assert.equal(res1.body.code, 'UPLOAD_TIMEOUT');
    assert.equal(res2.status, 408);
    assert.equal(res2.body.code, 'UPLOAD_TIMEOUT');

    // Concurrency slots are cleanly released; normal upload succeeds immediately afterwards
    const afterTimeoutUpload = await fetchJson(`${stack.baseUrl}/api/files`, {
      method: 'POST',
      headers: { ...ownerAuth, 'Content-Type': 'text/plain' },
      body: 'healthy-after-timeout-release',
    });
    assert.equal(afterTimeoutUpload.status, 200);
  });

  it('F-04: restricts non-owner PUT/POST /api/settings to top-level uiPrefs/theme whitelist and redacts host paths & import topology on non-owner GET /api/settings', async (t) => {
    const ownerPass = 'i5205-f04-owner';
    const editorTok = 'i5205-f04-editor';
    const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5205-f04-ws-'));
    const stack = await startGatewayStack({
      prefix: 'leaf-i5205-f04-',
      seed: (db) => {
        const now = Date.now();
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'openai/gpt-5', ?, 0, 0, ?)`,
          )
          .run(wsRoot, now);
      },
      gatewayOptions: {
        requireAuth: true,
        authPassphrase: ownerPass,
        editorToken: editorTok,
        workFileRoots: [wsRoot],
        workPathAliases: { '@host': wsRoot },
        env: { OPENAI_API_KEY: 'sk-test-owner-f04-0000000000' },
      },
    });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(wsRoot, { recursive: true, force: true });
    });

    const ownerHeaders = { Authorization: `Bearer ${ownerPass}`, 'Content-Type': 'application/json' };
    const editorHeaders = { Authorization: `Bearer ${editorTok}`, 'Content-Type': 'application/json' };

    // Seed Owner settings with host workspace paths, import topology, custom relay URL, and budget
    const subWs = path.join(wsRoot, 'project-alpha');
    fs.mkdirSync(subWs, { recursive: true });
    const ownerSeed = await fetchJson(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: ownerHeaders,
      body: JSON.stringify({
        settings: {
          workspaceDir: subWs,
          defaultWorkspace: subWs,
          providerBaseUrl: 'https://relay.example.test/v1',
          'desktop.imports': { primaryCodingCliId: 'cli-codex', importedCliIds: ['cli-codex'] },
          dailyBudgetCents: 2500,
          onboardingCompleted: true,
        },
      }),
    });
    assert.equal(ownerSeed.status, 200, `ownerSeed failed: ${ownerSeed.rawText}`);

    // 1. Editor attempts to stuff arbitrary non-blacklisted keys to exhaust 256-key / 64 KiB cap -> 403 FORBIDDEN
    const stuffingPatch: Record<string, string> = {};
    for (let i = 0; i < 200; i += 1) {
      stuffingPatch[`editor_filler_${i}`] = 'x'.repeat(250);
    }
    const stuffRes = await fetchJson(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: editorHeaders,
      body: JSON.stringify({ settings: stuffingPatch }),
    });
    assert.equal(stuffRes.status, 403);
    assert.equal(stuffRes.body.code, 'FORBIDDEN');

    // Scoped uiPrefs/theme or arbitrary single keys are rejected (400/403), and oversized theme strings are 400
    for (const badEditorBody of [
      { key: 'customFlag', value: '1' },
      { key: 'customFlag', scope: 'proj-1', value: '1' },
      { settings: { uiPrefs: { theme: 'dark' }, extraKey: 'forbidden' } },
    ]) {
      const res = await fetchJson(`${stack.baseUrl}/api/settings`, {
        method: 'POST',
        headers: editorHeaders,
        body: JSON.stringify(badEditorBody),
      });
      assert.equal(res.status, 403);
    }

    const hugeThemeRes = await fetchJson(`${stack.baseUrl}/api/settings`, {
      method: 'POST',
      headers: editorHeaders,
      body: JSON.stringify({ key: 'theme', value: 'd'.repeat(60_000) }),
    });
    assert.equal(hugeThemeRes.status, 400);

    const scopedThemeRes = await fetchJson(`${stack.baseUrl}/api/settings`, {
      method: 'POST',
      headers: editorHeaders,
      body: JSON.stringify({ key: 'theme', scope: 'agent1', value: 'dark' }),
    });
    assert.equal(scopedThemeRes.status, 400);

    // 2. Editor CAN still update top-level `uiPrefs` and `theme`
    const editorValidSave = await fetchJson<{
      settings: Record<string, unknown>;
      fields: Array<{ key: string }>;
    }>(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: editorHeaders,
      body: JSON.stringify({
        settings: {
          theme: 'dark',
          uiPrefs: { theme: 'dark', skin: 'slate', hints: false },
        },
      }),
    });
    assert.equal(editorValidSave.status, 200);
    assert.equal(editorValidSave.body.settings.theme, 'dark');

    // 3. Editor GET /api/settings (and PUT response) strips host paths, desktop.imports, providerBaseUrl, and budgets
    const editorGet = await fetchJson<{
      settings: Record<string, unknown>;
      fields: Array<{ key: string; value: unknown }>;
      credentials: unknown[];
    }>(`${stack.baseUrl}/api/settings`, { headers: { Authorization: `Bearer ${editorTok}` } });
    assert.equal(editorGet.status, 200);
    assert.deepEqual(editorGet.body.credentials, []);

    const redactedKeys = [
      'workspaceDir',
      'defaultWorkspace',
      'workFileRoots',
      'workPathAliases',
      'desktop.imports',
      'providerBaseUrl',
      'dailyBudgetCents',
      'maxConcurrent',
      'cliMaxConcurrent',
    ];
    for (const k of redactedKeys) {
      assert.equal(Object.hasOwn(editorGet.body.settings, k), false, `Editor settings must omit ${k}`);
      assert.equal(
        editorGet.body.fields.some((f) => f.key === k),
        false,
        `Editor fields[] must omit ${k}`,
      );
      assert.equal(Object.hasOwn(editorValidSave.body.settings, k), false, `Editor PUT response must omit ${k}`);
    }
    assert.equal(editorGet.rawText.includes(subWs), false, 'Editor GET /api/settings must not leak host workspace path');
    assert.equal(
      editorGet.rawText.includes('relay.example.test'),
      false,
      'Editor GET /api/settings must not leak custom providerBaseUrl',
    );
    // Essential non-sensitive runtime/UI projection remains available for Console rendering
    assert.equal(editorGet.body.settings.onboardingCompleted, true);
    assert.equal(editorGet.body.fields.find((f) => f.key === 'rootRuntime')?.value, 'api');
    assert.deepEqual(editorGet.body.settings.uiPrefs, { theme: 'dark', skin: 'slate', hints: false });

    // 4. Owner GET /api/settings still sees full workspaceDir & providerBaseUrl, and Owner incremental save succeeds
    const ownerGet = await fetchJson<{ settings: Record<string, unknown> }>(`${stack.baseUrl}/api/settings`, {
      headers: { Authorization: `Bearer ${ownerPass}` },
    });
    assert.equal(ownerGet.status, 200);
    assert.equal(ownerGet.body.settings.workspaceDir, fs.realpathSync(subWs));
    assert.equal(ownerGet.body.settings.providerBaseUrl, 'https://relay.example.test/v1');

    const ownerIncrementalSave = await fetchJson(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: ownerHeaders,
      body: JSON.stringify({ settings: { reasoningEffort: 'high' } }),
    });
    assert.equal(ownerIncrementalSave.status, 200);
  });

  it('F-05: enforces per-session/per-IP SSE caps + Owner reserve slots, and revokes plaintext Bearer SSE streams immediately on passphrase rotation', async (t) => {
    const initialOwnerPass = 'i5205-f05-initial-owner-pass';
    const rotatedOwnerPass = 'i5205-f05-rotated-owner-pass';
    const editorTok = 'i5205-f05-editor-token';
    const sessionSecret = 'i5205-f05-session-secret-0123456789abcdef';

    const stack = await startGatewayStack({
      prefix: 'leaf-i5205-f05-',
      gatewayOptions: (paths) => ({
        requireAuth: true,
        authPassphrase: initialOwnerPass,
        editorToken: editorTok,
        sessionSecret,
        trustProxy: 'loopback',
        env: {
          LEAF_DATA_DIR: paths.dir,
          LEAF_SSE_MAX_CONNECTIONS: '6',
          LEAF_SSE_OWNER_RESERVED_CONNECTIONS: '2',
          LEAF_SSE_MAX_PER_SESSION: '2',
          LEAF_SSE_MAX_PER_IP: '3',
        },
      }),
    });
    const cleanups: Array<() => void> = [];
    t.after(async () => {
      for (const fn of cleanups) fn();
      await stack.cleanup();
    });

    // Verify deterministic cred:<role>:<hmac> token ID matches computeCredentialCapBinding
    const expectedCredId = `cred:owner:${computeCredentialCapBinding(sessionSecret, 'owner', initialOwnerPass)}`;
    assert.equal(computeCredentialSessionTokenId(sessionSecret, 'owner', initialOwnerPass), expectedCredId);

    // Mint 3 distinct editor cookies so we can test per-session (2), per-IP (3), and Owner reserve (6 - 2 = 4)
    const mintEditorCookie = async (ip: string) => {
      const res = await fetch(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
        body: JSON.stringify({ token: editorTok }),
      });
      assert.equal(res.status, 200);
      return extractCookiePair(res);
    };

    const edCookie1 = await mintEditorCookie('198.51.100.50');
    const edCookie2 = await mintEditorCookie('198.51.100.50');
    const edCookie3 = await mintEditorCookie('198.51.100.51');

    // 1. Per-session cap (maxPerSession = 2): 3rd stream on edCookie1 returns 429 SSE_CONNECTION_LIMIT
    const s1 = await openRawSse(stack.port, '/api/sync/stream?since=0', {
      Cookie: edCookie1,
      'X-Forwarded-For': '198.51.100.50',
    });
    cleanups.push(s1.destroy);
    assert.equal(s1.status, 200);

    const s2 = await openRawSse(stack.port, '/api/sync/stream?since=0', {
      Cookie: edCookie1,
      'X-Forwarded-For': '198.51.100.50',
    });
    cleanups.push(s2.destroy);
    assert.equal(s2.status, 200);

    const s3SameSession = await openRawSse(stack.port, '/api/sync/stream?since=0', {
      Cookie: edCookie1,
      'X-Forwarded-For': '198.51.100.50',
    });
    assert.equal(s3SameSession.status, 429);
    assert.equal((JSON.parse(s3SameSession.bodyText ?? '{}') as { code: string }).code, 'SSE_CONNECTION_LIMIT');

    // 2. Per-IP cap (maxPerIp = 3): edCookie2 from same IP 198.51.100.50 can open 1 more (total 3 for IP), 4th from that IP is 429
    const s3SameIp = await openRawSse(stack.port, '/api/sync/stream?since=0', {
      Cookie: edCookie2,
      'X-Forwarded-For': '198.51.100.50',
    });
    cleanups.push(s3SameIp.destroy);
    assert.equal(s3SameIp.status, 200);

    const s4SameIp = await openRawSse(stack.port, '/api/sync/stream?since=0', {
      Cookie: edCookie2,
      'X-Forwarded-For': '198.51.100.50',
    });
    assert.equal(s4SameIp.status, 429);

    // 3. Owner reserve floor (maxConnections = 6, ownerReserved = 2 => non-owner ceiling = 4):
    //    edCookie3 from a DIFFERENT IP 198.51.100.51 can take the 4th non-owner slot, but 5th non-owner slot is 429!
    const s4OtherIp = await openRawSse(stack.port, '/api/sync/stream?since=0', {
      Cookie: edCookie3,
      'X-Forwarded-For': '198.51.100.51',
    });
    cleanups.push(s4OtherIp.destroy);
    assert.equal(s4OtherIp.status, 200);

    const s5ReserveBlocked = await openRawSse(stack.port, '/api/sync/stream?since=0', {
      Cookie: edCookie3,
      'X-Forwarded-For': '198.51.100.51',
    });
    assert.equal(s5ReserveBlocked.status, 429);

    // 4. Owner STILL connects cleanly using the 2 reserved slots (even from the saturated IP 198.51.100.50!)
    //    AND we connect via plaintext `Authorization: Bearer` + `X-Leaf-Token` to test credential-rotation revocation!
    const ownerBearerSync = await openRawSse(stack.port, '/api/sync/stream?since=0', {
      Authorization: `Bearer ${initialOwnerPass}`,
      'X-Forwarded-For': '198.51.100.50',
    });
    cleanups.push(ownerBearerSync.destroy);
    assert.equal(ownerBearerSync.status, 200);

    const ownerLeafTokenSync = await openRawSse(stack.port, '/api/sync/stream?since=0', {
      'X-Leaf-Token': initialOwnerPass,
      'X-Forwarded-For': '198.51.100.50',
    });
    cleanups.push(ownerLeafTokenSync.destroy);
    assert.equal(ownerLeafTokenSync.status, 200);

    // Free one editor slot and open an editor plaintext Bearer SSE stream to verify role isolation on rotation
    s4OtherIp.destroy();
    await new Promise((r) => setTimeout(r, 40));
    const editorBearerSync = await openRawSse(stack.port, '/api/sync/stream?since=0', {
      Authorization: `Bearer ${editorTok}`,
      'X-Forwarded-For': '198.51.100.52',
    });
    cleanups.push(editorBearerSync.destroy);
    assert.equal(editorBearerSync.status, 200);

    // 5. Rotate Owner passphrase via POST /api/nodes/lan-config -> BOTH plaintext Bearer/X-Leaf-Token Owner SSE streams close immediately!
    let editorBearerClosed = false;
    void editorBearerSync.closedPromise.then(() => {
      editorBearerClosed = true;
    });

    const rotateRes = await fetchJson(`${stack.baseUrl}/api/nodes/lan-config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: stack.baseUrl,
        Authorization: `Bearer ${initialOwnerPass}`,
      },
      body: JSON.stringify({ enabled: true, passphrase: rotatedOwnerPass }),
    });
    assert.equal(rotateRes.status, 200);

    await Promise.race([
      Promise.all([ownerBearerSync.closedPromise, ownerLeafTokenSync.closedPromise]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error('Timed out waiting for plaintext Bearer Owner SSE streams to close on rotation')), 2_000),
      ),
    ]);

    // Independent editor Bearer SSE stream stays open, and Owner can reconnect SSE immediately with rotatedOwnerPass!
    assert.equal(editorBearerClosed, false, 'Editor Bearer SSE stream must not close on Owner passphrase rotation');

    const ownerReconnected = await openRawSse(stack.port, '/api/sync/stream?since=0', {
      Authorization: `Bearer ${rotatedOwnerPass}`,
      'X-Forwarded-For': '198.51.100.50',
    });
    cleanups.push(ownerReconnected.destroy);
    assert.equal(ownerReconnected.status, 200);
  });
});
