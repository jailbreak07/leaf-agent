import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  clearCliModelsCacheForTests,
  resolveCliOnboardingActionSpec,
  type CliOnboardingActionCommandSpec,
  type GatewayCliOnboardingActionRunner,
} from '../src/index.ts';
import {
  getResponseCacheEntryCount,
  invalidateResponseCacheDomain,
  sendCachedJson,
} from '../src/routes/response-cache.ts';
import { buildIsolatedSlotReauthEnv } from '../src/routes/runtime-pools.ts';
import { getSyncResponseCacheStats } from '../src/routes/sync-and-sse.ts';
import { waitFor } from './helpers/async.ts';
import { fetchJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir, writeJson } from './helpers/tmp.ts';

function makeFakeCliBins(dir: string, names: readonly string[]): string {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const name of names) {
    const p = path.join(binDir, name);
    fs.writeFileSync(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  return binDir;
}

function makeMockRes(): { res: http.ServerResponse; bodyText: () => string } {
  const chunks: Buffer[] = [];
  const headers = new Map<string, string | number | readonly string[]>();
  const mock = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(k: string, v: string | number | readonly string[]) {
      headers.set(k.toLowerCase(), v);
      return this;
    },
    getHeader(k: string) {
      return headers.get(k.toLowerCase());
    },
    writeHead(status: number, hdrs?: Record<string, string | number>) {
      this.statusCode = status;
      this.headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers.set(k.toLowerCase(), v);
        }
      }
      return this;
    },
    write(chunk: Buffer | string) {
      this.headersSent = true;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end(chunk?: Buffer | string) {
      this.headersSent = true;
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      this.writableEnded = true;
      return this;
    },
  };
  return {
    res: mock as unknown as http.ServerResponse,
    bodyText: () => Buffer.concat(chunks).toString('utf8'),
  };
}

async function readSseSnapshot(url: string, stopPredicate: (acc: string) => boolean, timeoutMs = 4_000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  let acc = '';
  try {
    const res = await fetch(url, {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.ok(res.body);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      acc += decoder.decode(value, { stream: true });
      if (stopPredicate(acc)) {
        controller.abort();
        break;
      }
    }
  } catch (err) {
    if (!(err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }
  return acc;
}

describe('Gateway 5 verified regressions (CLI readiness cache, SSE delete leak, domain cache fence, settings queue atomicity, isolated slot reauth)', () => {
  it('1a. fresher POST /api/onboarding/cli-models probe overrides 5m recentScans in both directions for PUT /api/settings', async (t) => {
    const home = makeTmpDir('leaf-i5183-bug1a-');
    const binDir = makeFakeCliBins(home, ['codex', 'claude']);
    let codexAuthState: 'unauthenticated' | 'authenticated' = 'unauthenticated';
    let codexScanReadiness: 'needs_sign_in' | 'ready' = 'needs_sign_in';

    const prober = async (req: { cliId: string }) => ({
      ok: true,
      source: 'live' as const,
      authState: req.cliId === 'cli-codex' ? codexAuthState : ('authenticated' as const),
      installationState: 'available' as const,
      models: [{ id: req.cliId === 'cli-codex' ? 'gpt-5-codex' : 'claude-sonnet-4-5', isDefault: true, source: 'live' as const }],
      defaultModel: req.cliId === 'cli-codex' ? 'gpt-5-codex' : 'claude-sonnet-4-5',
    });

    const stack = await startGatewayStack({
      seed(_db, { settingsPath }) {
        writeJson(settingsPath, {
          onboardingCompleted: true,
          rootRuntime: 'claude-cli',
          projectRuntime: 'claude-cli',
          providerKind: 'local_cli',
          activeProviderKind: 'local_cli',
          'desktop.imports': {
            codingCliIds: ['cli-claude-code', 'cli-codex'],
            primaryCodingCliId: 'cli-claude-code',
          },
        });
      },
      gatewayOptions: ({ dir }) => ({
        requireAuth: false,
        env: { HOME: home, LEAF_DATA_DIR: dir, PATH: `${binDir}:${process.env.PATH ?? ''}` },
        probeCliModels: prober,
        scanLocalOnboardingTools: async () => ({
          ok: true,
          platform: 'linux',
          scannedAt: new Date().toISOString(),
          scanLatencyMs: 2,
          codingClis: [
            {
              id: 'cli-claude-code',
              name: 'Claude Code',
              binaryPath: path.join(binDir, 'claude'),
              version: '2.0.0',
              readiness: 'ready',
              credential: { kind: 'oauth_session', locator: 'claude', uploaded: false },
            },
            {
              id: 'cli-codex',
              name: 'Codex CLI',
              binaryPath: path.join(binDir, 'codex'),
              version: '0.99.0',
              readiness: codexScanReadiness,
              credential: codexScanReadiness === 'ready'
                ? { kind: 'oauth_session', locator: 'codex', uploaded: false }
                : null,
            },
          ],
          localModels: [],
        }),
      }),
    });
    t.after(async () => {
      clearCliModelsCacheForTests(prober);
      await stack.cleanup();
      fs.rmSync(home, { recursive: true, force: true });
    });

    // Warm recentScans with needs_sign_in for cli-codex.
    const initialScan = await fetchJson(`${stack.baseUrl}/api/onboarding/local-tools`);
    assert.equal(initialScan.status, 200);

    // Before login, switching to codex-cli must fail with CLI_NOT_SIGNED_IN.
    const blockedSave = await fetchJson<{ code?: string }>(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { rootRuntime: 'codex-cli', projectRuntime: 'codex-cli' } }),
    });
    assert.equal(blockedSave.status, 400);
    assert.equal(blockedSave.body.code, 'CLI_NOT_SIGNED_IN');

    // User signs in externally and refreshes /api/onboarding/cli-models WITHOUT re-calling /api/onboarding/local-tools.
    codexAuthState = 'authenticated';
    const refreshedModels = await fetchJson<{ authState?: string }>(`${stack.baseUrl}/api/onboarding/cli-models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'cli-codex', refresh: true }),
    });
    assert.equal(refreshedModels.status, 200);
    assert.equal(refreshedModels.body.authState, 'authenticated');

    // PUT /api/settings must now succeed immediately instead of being locked by the 5m recentScans entry.
    const allowedSave = await fetchJson<{ ok?: boolean }>(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { rootRuntime: 'codex-cli', projectRuntime: 'codex-cli' } }),
    });
    assert.equal(allowedSave.status, 200, allowedSave.rawText);

    // Reverse direction: scan sees ready, then user logs out and refreshes cli-models -> PUT /api/settings blocks immediately.
    codexScanReadiness = 'ready';
    assert.equal((await fetchJson(`${stack.baseUrl}/api/onboarding/local-tools`)).status, 200);
    assert.equal(
      (
        await fetchJson(`${stack.baseUrl}/api/settings`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ settings: { rootRuntime: 'claude-cli', projectRuntime: 'claude-cli' } }),
        })
      ).status,
      200,
    );

    codexAuthState = 'unauthenticated';
    const loggedOutProbe = await fetchJson<{ authState?: string }>(`${stack.baseUrl}/api/onboarding/cli-models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'cli-codex', refresh: true }),
    });
    assert.equal(loggedOutProbe.status, 200);
    assert.equal(loggedOutProbe.body.authState, 'unauthenticated');

    const blockedAfterLogout = await fetchJson<{ code?: string }>(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { rootRuntime: 'codex-cli', projectRuntime: 'codex-cli' } }),
    });
    assert.equal(blockedAfterLogout.status, 400, blockedAfterLogout.rawText);
    assert.equal(blockedAfterLogout.body.code, 'CLI_NOT_SIGNED_IN');
  });

  it('1b. successful in-app CLI login action invalidates recentScans so PUT /api/settings unlocks immediately', async (t) => {
    const home = makeTmpDir('leaf-i5183-bug1b-');
    const binDir = makeFakeCliBins(home, ['codex', 'claude']);
    let claudeReadiness: 'needs_sign_in' | 'ready' = 'needs_sign_in';

    const runner: GatewayCliOnboardingActionRunner = (_spec, _opts, callbacks) => {
      claudeReadiness = 'ready';
      setImmediate(() => callbacks.onFinish({ ok: true, exitCode: 0, message: 'logged in' }));
      return { cancel: () => undefined };
    };

    const stack = await startGatewayStack({
      seed(_db, { settingsPath }) {
        writeJson(settingsPath, {
          onboardingCompleted: true,
          rootRuntime: 'codex-cli',
          projectRuntime: 'codex-cli',
          providerKind: 'local_cli',
          activeProviderKind: 'local_cli',
        });
      },
      gatewayOptions: ({ dir }) => ({
        requireAuth: false,
        env: { HOME: home, LEAF_DATA_DIR: dir, PATH: `${binDir}:${process.env.PATH ?? ''}` },
        runCliOnboardingAction: runner,
        scanLocalOnboardingTools: async () => ({
          ok: true,
          platform: 'linux',
          scannedAt: new Date().toISOString(),
          scanLatencyMs: 2,
          codingClis: [
            {
              id: 'cli-codex',
              name: 'Codex CLI',
              binaryPath: path.join(binDir, 'codex'),
              version: '0.99.0',
              readiness: 'ready',
              credential: { kind: 'oauth_session', locator: 'codex', uploaded: false },
            },
            {
              id: 'cli-claude-code',
              name: 'Claude Code',
              binaryPath: path.join(binDir, 'claude'),
              version: '2.0.0',
              readiness: claudeReadiness,
              credential: claudeReadiness === 'ready'
                ? { kind: 'oauth_session', locator: 'claude', uploaded: false }
                : null,
            },
          ],
          localModels: [],
        }),
      }),
    });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(home, { recursive: true, force: true });
    });

    assert.equal((await fetchJson(`${stack.baseUrl}/api/onboarding/local-tools`)).status, 200);

    const loginStart = await fetchJson<{ job?: { jobId: string } }>(`${stack.baseUrl}/api/onboarding/cli-action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'cli-claude-code', action: 'login' }),
    });
    assert.equal(loginStart.status, 200, loginStart.rawText);
    const jobId = loginStart.body.job!.jobId;

    await waitFor(async () => {
      const polled = await fetchJson<{ job?: { status: string } }>(
        `${stack.baseUrl}/api/onboarding/cli-action/${encodeURIComponent(jobId)}`,
      );
      return polled.body.job?.status === 'succeeded';
    });

    const saveRes = await fetchJson<{ ok?: boolean }>(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { rootRuntime: 'claude-cli', projectRuntime: 'claude-cli' } }),
    });
    assert.equal(saveRes.status, 200, saveRes.rawText);
  });

  it('2. DELETE /api/(issues|messages|inbox)/:id purges SSE recentSyncActions & syncFrameCache so /api/sync/stream never leaks deleted content', async (t) => {
    const secretIssueTitle = 'TOP_SECRET_DELETED_TITLE_9911';
    const secretMsgText = 'TOP_SECRET_DELETED_MSG_8822';
    const secretInboxText = 'TOP_SECRET_DELETED_INBOX_7733';

    const stack = await startGatewayStack({
      seed(db, { dir }) {
        db.raw.prepare("INSERT INTO actors(id,kind,name,status,work_dir,updated_at) VALUES ('root','root','root','idle',?,1)").run(dir);
        db.raw.exec(`
          INSERT INTO issues(id,num,title,body,status,created_at,updated_at,meta) VALUES
            ('I1',1,'Public Kept Issue','safe body','todo',1,1,'{}'),
            ('I2',2,'${secretIssueTitle}','secret body','todo',2,2,'{}');
          INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES
            ('msg-keep','root','assistant','say','safe message',3,'{}'),
            ('msg-del','root','assistant','say','${secretMsgText}',4,'{}');
          INSERT INTO inbox(seq,target_actor_id,sender_id,kind,ref_id,payload,deliver_at,created_at) VALUES
            (1,'root','user','message','I1','{"text":"kept inbox"}',5,5),
            (2,'root','user','message',NULL,'{"text":"${secretInboxText}"}',6,6);
        `);
        db.appendSyncAction('issue', 'I1', 'upsert', { id: 'I1', title: 'Public Kept Issue', status: 'todo' }, 1);
        db.appendSyncAction('issue', 'I2', 'upsert', { id: 'I2', title: secretIssueTitle, status: 'todo' }, 2);
        db.appendSyncAction('message', 'msg-keep', 'upsert', { id: 'msg-keep', kind: 'say', summary: 'safe message' }, 3);
        db.appendSyncAction('message', 'msg-del', 'upsert', { id: 'msg-del', kind: 'say', summary: secretMsgText }, 4);
        db.appendSyncAction('inbox', '1', 'upsert', { seq: 1, senderId: 'user', kind: 'message', text: 'kept inbox' }, 5);
        db.appendSyncAction('inbox', '2', 'upsert', { seq: 2, senderId: 'user', kind: 'message', text: secretInboxText }, 6);
      },
      gatewayOptions: {
        requireAuth: false,
      },
    });
    t.after(async () => {
      await stack.cleanup();
    });

    // Warm SSE recentSyncActions and syncFrameCache via /api/sync/stream.
    const warmedSse = await readSseSnapshot(
      `${stack.baseUrl}/api/sync/stream?since=0&batch=1`,
      (txt) => txt.includes(secretIssueTitle) && txt.includes(secretMsgText) && txt.includes(secretInboxText),
    );
    assert.ok(warmedSse.includes(secretIssueTitle));
    assert.ok(warmedSse.includes(secretMsgText));
    assert.ok(warmedSse.includes(secretInboxText));
    assert.ok(getSyncResponseCacheStats(stack.gateway.store).recentSyncActionEntries >= 6);

    const boot = await fetchJson<{ dbEpoch?: string }>(`${stack.baseUrl}/api/bootstrap`);
    assert.equal(boot.status, 200);
    const dbEpoch = boot.body.dbEpoch!;
    assert.ok(dbEpoch);

    // Permanently delete I2, msg-del, and inbox seq 2.
    for (const target of ['issues/I2', 'messages/msg-del', 'inbox/2']) {
      const delRes = await fetchJson(`${stack.baseUrl}/api/${target}?confirm=true&dbEpoch=${encodeURIComponent(dbEpoch)}`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200, delRes.rawText);
    }

    const statsAfterDelete = getSyncResponseCacheStats(stack.gateway.store);
    assert.equal(statsAfterDelete.recentSyncActionEntries, 0);
    assert.equal(statsAfterDelete.syncFrameEntries, 0);

    // Compare HTTP /api/sync and SSE /api/sync/stream from cursor since=1 (and since=0).
    const httpSync = await fetchJson<{ seq: number; actions: Array<{ seq: number }> }>(`${stack.baseUrl}/api/sync?since=1`);
    assert.equal(httpSync.status, 200);
    assert.ok(!httpSync.rawText.includes(secretIssueTitle));
    assert.ok(!httpSync.rawText.includes(secretMsgText));
    assert.ok(!httpSync.rawText.includes(secretInboxText));

    const lastVisibleSeq = httpSync.body.actions.at(-1)?.seq ?? httpSync.body.seq;
    assert.ok(typeof lastVisibleSeq === 'number' && lastVisibleSeq > 6);
    for (const since of [0, 1]) {
      const replaySse = await readSseSnapshot(
        `${stack.baseUrl}/api/sync/stream?since=${since}&batch=1`,
        (txt) => txt.includes(`id: ${lastVisibleSeq}\n`),
      );
      assert.ok(replaySse.includes(`id: ${lastVisibleSeq}\n`), `expected SSE stream to catch up to ${lastVisibleSeq}`);
      assert.equal(replaySse.includes(secretIssueTitle), false, 'deleted issue title must never leak via SSE replay');
      assert.equal(replaySse.includes(secretMsgText), false, 'deleted message text must never leak via SSE replay');
      assert.equal(replaySse.includes(secretInboxText), false, 'deleted inbox text must never leak via SSE replay');
    }
  });

  it('3. invalidateResponseCacheDomain generation fence blocks stale in-flight async computations (including GET /api/bootstrap vs PUT /api/settings)', async (t) => {
    // Part A: deterministic async fence unit verification on sendCachedJson + invalidateResponseCacheDomain.
    const fakeStore = {
      getDataVersion: () => 1,
    } as unknown as Parameters<typeof sendCachedJson>[0];

    let currentTheme = 'light';
    let releaseFirstCompute!: () => void;
    let firstComputeStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      firstComputeStarted = resolve;
    });
    const gatePromise = new Promise<void>((resolve) => {
      releaseFirstCompute = resolve;
    });

    let computeCalls = 0;
    const r1 = makeMockRes();
    const p1 = sendCachedJson(
      fakeStore,
      r1.res,
      'bootstrap:test',
      async () => {
        computeCalls += 1;
        const capturedTheme = currentTheme;
        if (computeCalls === 1) {
          firstComputeStarted();
          await gatePromise;
        }
        return { uiPrefs: { theme: capturedTheme } };
      },
      { domain: 'bootstrap' },
    );

    await startedPromise;
    // Concurrent mutation updates state and invalidates 'bootstrap' while p1 is still in-flight on cold cache.
    currentTheme = 'dark';
    invalidateResponseCacheDomain(fakeStore, 'bootstrap');

    // A concurrent reader arriving BEFORE p1 settles must NOT join p1's invalidated in-flight promise.
    const r2 = makeMockRes();
    await sendCachedJson(
      fakeStore,
      r2.res,
      'bootstrap:test',
      async () => {
        computeCalls += 1;
        return { uiPrefs: { theme: currentTheme } };
      },
      { domain: 'bootstrap' },
    );
    assert.deepEqual(JSON.parse(r2.bodyText()), { uiPrefs: { theme: 'dark' } });
    assert.equal(getResponseCacheEntryCount(fakeStore), 1);

    // Now let stale p1 finish; it must NOT overwrite the cached 'dark' entry with 'light'.
    releaseFirstCompute();
    await p1;
    assert.deepEqual(JSON.parse(r1.bodyText()), { uiPrefs: { theme: 'light' } });

    const r3 = makeMockRes();
    await sendCachedJson(
      fakeStore,
      r3.res,
      'bootstrap:test',
      async () => {
        computeCalls += 1;
        return { uiPrefs: { theme: currentTheme } };
      },
      { domain: 'bootstrap' },
    );
    assert.deepEqual(JSON.parse(r3.bodyText()), { uiPrefs: { theme: 'dark' } });
    assert.equal(computeCalls, 2, 'r3 must hit the fresh generation-1 cached entry without recomputing');

    // Part B: real GatewayServer + real Git worktree actor async GET /api/bootstrap vs PUT /api/settings race.
    const gitRepoDir = makeTmpDir('leaf-i5183-git-');
    execFileSync('git', ['init', '-q'], { cwd: gitRepoDir });
    fs.writeFileSync(path.join(gitRepoDir, 'README.md'), 'hello\n');
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', 'README.md'], { cwd: gitRepoDir });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'], { cwd: gitRepoDir });

    const stack = await startGatewayStack({
      seed(db, { settingsPath }) {
        db.raw
          .prepare("INSERT INTO actors(id,kind,name,status,work_dir,updated_at) VALUES ('root','root','Master','idle',?,1)")
          .run(gitRepoDir);
        writeJson(settingsPath, {
          onboardingCompleted: true,
          uiPrefs: { theme: 'light' },
        });
      },
      gatewayOptions: {
        requireAuth: false,
      },
    });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(gitRepoDir, { recursive: true, force: true });
    });

    const inFlightBootstrap = fetchJson<{ uiPrefs?: { theme?: string } }>(`${stack.baseUrl}/api/bootstrap`);
    const updateTheme = await fetchJson(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { uiPrefs: { theme: 'dark' } } }),
    });
    assert.equal(updateTheme.status, 200, updateTheme.rawText);
    await inFlightBootstrap;

    const freshBootstrap = await fetchJson<{ uiPrefs?: { theme?: string } }>(`${stack.baseUrl}/api/bootstrap`);
    assert.equal(freshBootstrap.status, 200);
    assert.equal(freshBootstrap.body.uiPrefs?.theme, 'dark');
  });

  it('4. concurrent PUT /api/settings and POST /api/onboarding/provider serialize actor-sync, persistence, and rollback without split-brain', async (t) => {
    const home = makeTmpDir('leaf-i5183-bug4-');
    const stack = await startGatewayStack({
      seed(db, { dir, settingsPath }) {
        db.raw
          .prepare("INSERT INTO actors(id,kind,name,status,model,work_dir,updated_at) VALUES ('root','root','Master','idle','api:openai/gpt-4o',?,1)")
          .run(dir);
        writeJson(settingsPath, {
          onboardingCompleted: true,
          rootRuntime: 'api',
          projectRuntime: 'api',
          providerKind: 'openai',
          activeProviderKind: 'openai',
          'model.root': 'api:openai/gpt-4o',
          defaultModel: 'api:openai/gpt-4o',
        });
        writeJson(path.join(dir, 'provider-keys.json'), {
          version: 1,
          defaultProvider: 'openai',
          providers: {
            openai: {
              slots: [{ apiKey: 'sk-openai-seed-key-1234' }],
            },
          },
        });
      },
      gatewayOptions: ({ dir }) => ({
        requireAuth: false,
        env: { HOME: home, LEAF_DATA_DIR: dir },
      }),
    });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(home, { recursive: true, force: true });
    });

    // Inject an artificial async delay after the first bridge patchActor write so an unserialized concurrent
    // save would overwrite actors.model mid-verification and trigger cross-request rollback split-brain.
    const bridge = (stack.gateway as unknown as { bridge: { patchActor?: (...args: unknown[]) => Promise<unknown> } }).bridge;
    const origPatchActor = bridge.patchActor?.bind(bridge);
    assert.ok(origPatchActor, 'expected real KernelWriteBridge.patchActor');
    let callIdx = 0;
    let failModelSubstring: string | null = null;
    bridge.patchActor = async (...args: unknown[]) => {
      const fields = args[1] as { model?: string } | undefined;
      if (failModelSubstring && typeof fields?.model === 'string' && fields.model.includes(failModelSubstring)) {
        throw new Error('SIMULATED_ACTOR_SYNC_FAILURE');
      }
      callIdx += 1;
      const myIdx = callIdx;
      const res = await origPatchActor(...args);
      if (myIdx === 1) {
        await new Promise((r) => setTimeout(r, 35));
      }
      return res;
    };

    const putModel = (model: string) =>
      fetchJson<{ ok?: boolean; code?: string; settings?: Record<string, unknown> }>(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          settings: {
            rootRuntime: 'api',
            projectRuntime: 'api',
            providerKind: 'openai',
            activeProviderKind: 'openai',
            'model.root': model,
          },
        }),
      });

    const [resA, resB] = await Promise.all([putModel('api:openai/gpt-4.1'), putModel('api:openai/o3')]);
    assert.equal(resA.status, 200, resA.rawText);
    assert.equal(resB.status, 200, resB.rawText);

    const diskSettings = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
    const actorRow = stack.db.raw.prepare("SELECT model FROM actors WHERE id = 'root'").get() as { model: string };
    assert.equal(diskSettings['model.root'], 'o3');
    assert.equal(actorRow.model, 'o3', 'settings.json and SQLite actors.model must never split-brain');

    // Concurrent onboarding provider save that fails actor-sync must roll back ONLY its own tentative key edit
    // and never clobber a concurrent PUT /api/settings save.
    failModelSubstring = 'claude-3-7-sonnet';
    const [providerFailRes, settingsWinRes] = await Promise.all([
      fetchJson(`${stack.baseUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'anthropic',
          apiKey: 'sk-ant-' + 'failing-key-9999',
          model: 'claude-3-7-sonnet',
          setAsRuntime: true,
        }),
      }),
      putModel('api:openai/gpt-4.1-mini'),
    ]);
    assert.equal(providerFailRes.status, 502, providerFailRes.rawText);
    assert.equal(settingsWinRes.status, 200, settingsWinRes.rawText);

    const afterDisk = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
    const afterActor = stack.db.raw.prepare("SELECT model FROM actors WHERE id = 'root'").get() as { model: string };
    const afterKeys = JSON.parse(fs.readFileSync(path.join(stack.dir, 'provider-keys.json'), 'utf8')) as {
      defaultProvider?: string;
      providers?: Record<string, unknown>;
    };
    assert.equal(afterDisk['model.root'], 'gpt-4.1-mini');
    assert.equal(afterActor.model, 'gpt-4.1-mini');
    assert.equal(afterKeys.defaultProvider, 'openai');
    assert.equal(afterKeys.providers?.anthropic, undefined);
  });

  it('5. isolated slot reauth sets GEMINI_HOME/AGY_HOME/KIMI_CODE_HOME/PI_CODING_AGENT_DIR, passes --gemini-dir to agy, fixes codex deviceAuth:false reauthMode, and preserves clientLocality & inputUrl on dedup', async (t) => {
    const tmp = makeTmpDir('leaf-i5183-bug5-');
    const binDir = makeFakeCliBins(tmp, ['agy', 'kimi', 'pi', 'codex']);
    const seedAgy = path.join(tmp, 'seed-agy');
    const seedKimi = path.join(tmp, 'seed-kimi');
    const seedPi = path.join(tmp, 'seed-pi');
    const seedCodex = path.join(tmp, 'seed-codex');
    for (const d of [seedAgy, seedKimi, seedPi, seedCodex]) fs.mkdirSync(d, { recursive: true });

    // Unit check: buildIsolatedSlotReauthEnv + resolveCliOnboardingActionSpec for agy/kimi/pi.
    const agyEnv = buildIsolatedSlotReauthEnv(seedAgy, 'cli-antigravity');
    assert.equal(agyEnv.envAdditions.GEMINI_HOME, path.join(seedAgy, '.gemini'));
    assert.equal(agyEnv.envAdditions.GEMINI_CLI_HOME, path.join(seedAgy, '.gemini'));
    assert.equal(agyEnv.envAdditions.AGY_HOME, path.join(seedAgy, '.gemini', 'antigravity-cli'));
    assert.equal(agyEnv.envAdditions.KIMI_CODE_HOME, path.join(seedAgy, '.kimi-code'));
    assert.equal(agyEnv.envAdditions.PI_CODING_AGENT_DIR, path.join(seedAgy, '.pi', 'agent'));
    assert.ok(agyEnv.envUnset.includes('OAR_PI_AGENT_DIR'));
    assert.equal(agyEnv.envAdditions.OAR_PI_AGENT_DIR, undefined);

    const agySpec = resolveCliOnboardingActionSpec('cli-antigravity', 'login', {
      env: { PATH: binDir, HOME: tmp, GEMINI_HOME: '/host/leaked/.gemini' },
      platform: 'linux',
      includeSystemDirs: false,
      envAdditions: agyEnv.envAdditions,
      envUnset: agyEnv.envUnset,
    });
    assert.equal(agySpec.ok, true);
    if (agySpec.ok) {
      assert.deepEqual(agySpec.spec.args, ['acp', '--login', '--gemini-dir', path.join(seedAgy, '.gemini')]);
    }

    // Real HTTP route check: POST /api/runtime-pools/:nodeId/:slotId/reauth for agy, kimi, pi, and codex (deviceAuth: false + dedup).
    const capturedSpecs: CliOnboardingActionCommandSpec[] = [];
    const pendingFinishers = new Map<string, () => void>();
    const runner: GatewayCliOnboardingActionRunner = (spec, _opts, callbacks) => {
      capturedSpecs.push(spec);
      if (spec.cliId === 'cli-codex') {
        pendingFinishers.set(spec.cliId, () => callbacks.onFinish({ ok: true, exitCode: 0, message: 'done' }));
      } else {
        setImmediate(() => callbacks.onFinish({ ok: true, exitCode: 0, message: 'done' }));
      }
      return { cancel: () => undefined };
    };

    const stack = await startGatewayStack({
      seed(_db, { dir }) {
        const now = Date.now();
        writeJson(path.join(dir, 'runtime-state.json'), {
          version: 1,
          updatedAt: now,
          runtimes: {
            'agy-slot-1': {
              agentType: 'agy',
              cooldownUntil: null,
              authQuarantinedUntil: now + 3_600_000,
              authQuarantineReason: '401 token expired',
              haltedFatal: false,
              fatalReason: null,
              consecutive429: 0,
              updatedAt: now,
            },
            'kimi-slot-1': {
              agentType: 'kimi',
              cooldownUntil: null,
              authQuarantinedUntil: now + 3_600_000,
              authQuarantineReason: '401 token expired',
              haltedFatal: false,
              fatalReason: null,
              consecutive429: 0,
              updatedAt: now,
            },
            'pi-slot-1': {
              agentType: 'pi',
              cooldownUntil: null,
              authQuarantinedUntil: now + 3_600_000,
              authQuarantineReason: '401 token expired',
              haltedFatal: false,
              fatalReason: null,
              consecutive429: 0,
              updatedAt: now,
            },
            'codex-slot-1': {
              agentType: 'codex',
              cooldownUntil: null,
              authQuarantinedUntil: now + 3_600_000,
              authQuarantineReason: '401 token expired',
              haltedFatal: false,
              fatalReason: null,
              consecutive429: 0,
              updatedAt: now,
            },
          },
        });
      },
      gatewayOptions: ({ dir }) => ({
        requireAuth: false,
        runCliOnboardingAction: runner,
        env: {
          HOME: tmp,
          LEAF_DATA_DIR: dir,
          LEAF_NODE_ID: 'node-local',
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'agy-slot-1', seedHomeDir: seedAgy }]),
          LEAF_DELEGATE_KIMI_ACCOUNTS_JSON: JSON.stringify([{ id: 'kimi-slot-1', seedHomeDir: seedKimi }]),
          LEAF_DELEGATE_PI_ACCOUNTS_JSON: JSON.stringify([{ id: 'pi-slot-1', seedHomeDir: seedPi }]),
          LEAF_DELEGATE_CODEX_ACCOUNTS_JSON: JSON.stringify([{ id: 'codex-slot-1', seedHomeDir: seedCodex }]),
        },
      }),
    });
    t.after(async () => {
      pendingFinishers.get('cli-codex')?.();
      await stack.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    for (const slotId of ['agy-slot-1', 'kimi-slot-1']) {
      const res = await fetchJson<{ job?: { jobId: string } }>(
        `${stack.baseUrl}/api/runtime-pools/node-local/${slotId}/reauth`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      assert.equal(res.status, 200, res.rawText);
      const jobId = res.body.job!.jobId;
      await waitFor(async () => {
        const p = await fetchJson<{ job?: { status: string } }>(
          `${stack.baseUrl}/api/runtime-pools/reauth/${encodeURIComponent(jobId)}`,
        );
        return p.body.job?.status === 'succeeded';
      });
    }

    // Pi refuses plain non-PTY pipes and must fail fast with terminal guidance instead of spawning.
    const piRes = await fetchJson<{ job?: { status: string; reauthMode?: string; message?: string } }>(
      `${stack.baseUrl}/api/runtime-pools/node-local/pi-slot-1/reauth`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    assert.equal(piRes.status, 200, piRes.rawText);
    assert.equal(piRes.body.job?.status, 'failed');
    assert.equal(piRes.body.job?.reauthMode, 'terminal_command');
    assert.match(piRes.body.job?.message ?? '', /PTY|终端/);

    const agyCaptured = capturedSpecs.find((s) => s.cliId === 'cli-antigravity');
    assert.ok(agyCaptured);
    assert.deepEqual(agyCaptured.args, ['acp', '--login', '--gemini-dir', path.join(seedAgy, '.gemini')]);
    assert.equal(agyCaptured.envAdditions?.GEMINI_HOME, path.join(seedAgy, '.gemini'));
    assert.equal(agyCaptured.envAdditions?.AGY_HOME, path.join(seedAgy, '.gemini', 'antigravity-cli'));

    const kimiCaptured = capturedSpecs.find((s) => s.cliId === 'cli-kimi');
    assert.ok(kimiCaptured);
    assert.deepEqual(kimiCaptured.args, ['login']);
    assert.equal(kimiCaptured.envAdditions?.KIMI_CODE_HOME, path.join(seedKimi, '.kimi-code'));

    assert.equal(capturedSpecs.find((s) => s.cliId === 'cli-pi'), undefined);

    // Codex with deviceAuth: false must report reauthMode: 'browser_url' and omit '--device-auth'.
    const codexStart = await fetchJson<{
      clientLocality?: string;
      inputUrl?: string;
      job?: { jobId: string; reauthMode?: string };
    }>(`${stack.baseUrl}/api/runtime-pools/node-local/codex-slot-1/reauth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceAuth: false }),
    });
    assert.equal(codexStart.status, 200, codexStart.rawText);
    assert.equal(codexStart.body.job?.reauthMode, 'browser_url');
    assert.equal(codexStart.body.clientLocality, 'local');
    assert.equal(
      codexStart.body.inputUrl,
      `/api/runtime-pools/reauth/${encodeURIComponent(codexStart.body.job!.jobId)}/input`,
    );
    const codexCaptured = capturedSpecs.find((s) => s.cliId === 'cli-codex');
    assert.ok(codexCaptured);
    assert.deepEqual(codexCaptured.args, ['login']);

    // Re-triggering while active hits dedup and must preserve clientLocality & inputUrl.
    const codexDedup = await fetchJson<{
      clientLocality?: string;
      inputUrl?: string;
      job?: { jobId: string; reauthMode?: string };
    }>(`${stack.baseUrl}/api/runtime-pools/node-local/codex-slot-1/reauth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceAuth: false }),
    });
    assert.equal(codexDedup.status, 200, codexDedup.rawText);
    assert.equal(codexDedup.body.job?.jobId, codexStart.body.job?.jobId);
    assert.equal(codexDedup.body.clientLocality, 'local');
    assert.equal(codexDedup.body.inputUrl, codexStart.body.inputUrl);

    pendingFinishers.get('cli-codex')?.();
  });
});
