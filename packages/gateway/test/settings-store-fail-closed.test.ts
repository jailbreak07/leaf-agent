import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { atomicWriteFile } from '../src/atomic-write-sync.ts';
import { GatewayServer, startGateway } from '../src/server.ts';
import { RuntimeSettingsStore } from '../src/settings-store.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { fetchJson } from './helpers/http.ts';

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r82-settings-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    });
}

function makeErrno(code: string, message = `${code} simulated`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

describe('RuntimeSettingsStore fail-closed & retry semantics (R82-4)', () => {
  it('treats ENOENT as empty settings and allows initial setPatch', async () => {
    await withTempDir((dir) => {
      const filePath = path.join(dir, 'settings.json');
      const store = new RuntimeSettingsStore(filePath);

      assert.deepEqual(store.readAll(), {});
      assert.deepEqual(store.readAllStrict(), {});

      const saved = store.setPatch({
        workspaceDir: '/tmp/example-workspace/work',
        budgetDailyCents: 500,
        budgetMonthlyCents: 5000,
      });
      assert.equal(saved.workspaceDir, '/tmp/example-workspace/work');
      assert.equal(saved.budgetDailyCents, 500);
      assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), {
        workspaceDir: '/tmp/example-workspace/work',
        budgetDailyCents: 500,
        budgetMonthlyCents: 5000,
      });
    });
  });

  it('atomicWriteFile syncs the complete private file before replacing settings and cleans up on sync failure', async (t) => {
    await withTempDir((dir) => {
      const target = path.join(dir, 'settings.json');
      const next = '{"theme":"dark"}\n';
      atomicWriteFile(dir, 'settings.json', '{}\n');
      if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);

      t.mock.method(fs, 'fsyncSync', (fd: number) => {
        const stat = fs.fstatSync(fd);
        assert.equal(stat.size, Buffer.byteLength(next));
        if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o600);
        throw makeErrno('EIO');
      });
      assert.throws(() => atomicWriteFile(dir, 'settings.json', next), { code: 'EIO' });
      assert.equal(fs.readFileSync(target, 'utf8'), '{}\n');
      assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
    });
  });

  it('fails closed on truncated/corrupt JSON and never overwrites settings.json with {} + patch', async () => {
    await withTempDir((dir) => {
      const filePath = path.join(dir, 'settings.json');
      const store = new RuntimeSettingsStore(filePath);
      store.setPatch({
        workspaceDir: '/tmp/example-workspace/work',
        budgetDailyCents: 500,
        budgetMonthlyCents: 5000,
        rootRuntime: 'api',
        defaultModel: 'openai/gpt-5',
      });

      const truncated = '{"workspaceDir":"/tmp/example-workspace/work","budgetDailyCents":50';
      fs.writeFileSync(filePath, truncated, 'utf8');

      assert.throws(
        () => store.readAllStrict(),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 409 &&
          (err as { code?: string }).code === 'SETTINGS_CORRUPT',
      );

      assert.throws(
        () => store.setPatch({ theme: 'dark' }, false),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 409 &&
          (err as { code?: string }).code === 'SETTINGS_CORRUPT',
      );

      // Existing file must remain untouched on disk (not wiped to {"theme":"dark"})
      assert.equal(fs.readFileSync(filePath, 'utf8'), truncated);

      // Best-effort readAll() preserves last-known-good cached settings instead of dropping budget limits
      const fallback = store.readAll();
      assert.equal(fallback.workspaceDir, '/tmp/example-workspace/work');
      assert.equal(fallback.budgetDailyCents, 500);
    });
  });

  it('detects same-size same-mtime corruption on setPatch because setPatch bypasses cache', async () => {
    await withTempDir((dir) => {
      const filePath = path.join(dir, 'settings.json');
      const store = new RuntimeSettingsStore(filePath);
      store.setPatch({ a: 1 });
      const origStat = fs.lstatSync(filePath);
      const origRaw = fs.readFileSync(filePath, 'utf8');
      const corruptSameLen = '{'.repeat(origRaw.length);
      fs.writeFileSync(filePath, corruptSameLen, 'utf8');
      fs.utimesSync(filePath, origStat.atime, origStat.mtime);

      assert.throws(
        () => store.setPatch({ theme: 'dark' }, false),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 409 &&
          (err as { code?: string }).code === 'SETTINGS_CORRUPT',
      );
      assert.equal(fs.readFileSync(filePath, 'utf8'), corruptSameLen);
    });
  });

  it('fails closed on non-object JSON roots (array, null, primitive)', async () => {
    await withTempDir((dir) => {
      const filePath = path.join(dir, 'settings.json');
      const store = new RuntimeSettingsStore(filePath);
      for (const badJson of ['[]', 'null', '42', '"hello"']) {
        fs.writeFileSync(filePath, badJson, 'utf8');
        assert.throws(
          () => store.readAllStrict(),
          (err: unknown) =>
            (err as { status?: number; code?: string }).status === 409 &&
            (err as { code?: string }).code === 'SETTINGS_CORRUPT',
        );
        assert.throws(
          () => store.setPatch({ theme: 'dark' }, false),
          (err: unknown) =>
            (err as { status?: number; code?: string }).status === 409 &&
            (err as { code?: string }).code === 'SETTINGS_CORRUPT',
        );
        assert.equal(fs.readFileSync(filePath, 'utf8'), badJson);
      }
    });
  });

  it('retries transient Windows EBUSY/EPERM read errors and succeeds without data loss', async () => {
    await withTempDir((dir) => {
      const filePath = path.join(dir, 'settings.json');
      fs.writeFileSync(
        filePath,
        JSON.stringify({ workspaceDir: '/tmp/example-workspace/work', budgetDailyCents: 500 }, null, 2),
        'utf8',
      );

      let openCalls = 0;
      const store = new RuntimeSettingsStore(filePath, {
        retryAttempts: 4,
        retryBaseDelayMs: 5,
        fsOps: {
          openSync: ((...args: Parameters<typeof fs.openSync>) => {
            openCalls += 1;
            if (openCalls === 1) throw makeErrno('EBUSY');
            if (openCalls === 2) throw makeErrno('EPERM');
            return fs.openSync(...args);
          }) as typeof fs.openSync,
        },
      });

      const merged = store.setPatch({ theme: 'dark' }, false);
      assert.equal(openCalls, 3);
      assert.equal(merged.workspaceDir, '/tmp/example-workspace/work');
      assert.equal(merged.budgetDailyCents, 500);
      assert.equal(merged.theme, 'dark');
    });
  });

  it('retries concurrent atomic rename inode-change races and succeeds', async () => {
    await withTempDir((dir) => {
      const filePath = path.join(dir, 'settings.json');
      fs.writeFileSync(
        filePath,
        JSON.stringify({ workspaceDir: '/tmp/example-workspace/work', budgetDailyCents: 500 }, null, 2),
        'utf8',
      );

      let fstatCalls = 0;
      const store = new RuntimeSettingsStore(filePath, {
        retryAttempts: 3,
        retryBaseDelayMs: 5,
        fsOps: {
          fstatSync: ((fd: number) => {
            fstatCalls += 1;
            const real = fs.fstatSync(fd);
            if (fstatCalls === 1) {
              return Object.assign(Object.create(Object.getPrototypeOf(real)), real, { ino: real.ino + 1 });
            }
            return real;
          }) as typeof fs.fstatSync,
        },
      });

      const merged = store.setPatch({ theme: 'dark' }, false);
      assert.equal(fstatCalls, 2);
      assert.equal(merged.workspaceDir, '/tmp/example-workspace/work');
      assert.equal(merged.budgetDailyCents, 500);
      assert.equal(merged.theme, 'dark');
    });
  });

  it('fails closed with 503 SETTINGS_UNAVAILABLE when EBUSY/EPERM persists beyond retries', async () => {
    await withTempDir((dir) => {
      const filePath = path.join(dir, 'settings.json');
      const initial = { workspaceDir: '/tmp/example-workspace/work', budgetDailyCents: 500 };
      fs.writeFileSync(filePath, JSON.stringify(initial, null, 2), 'utf8');

      let attempts = 0;
      const store = new RuntimeSettingsStore(filePath, {
        retryAttempts: 3,
        retryBaseDelayMs: 5,
        fsOps: {
          openSync: (() => {
            attempts += 1;
            throw makeErrno('EBUSY', 'file locked by antivirus');
          }) as typeof fs.openSync,
        },
      });

      assert.throws(
        () => store.setPatch({ theme: 'dark' }, false),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 503 &&
          (err as { code?: string }).code === 'SETTINGS_UNAVAILABLE',
      );
      assert.equal(attempts, 3);
      assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), initial);
      assert.deepEqual(store.readAll(), {});
    });
  });

  it('HTTP POST /api/settings returns 409 SETTINGS_CORRUPT and leaves corrupt settings.json untouched', async () => {
    const stack = await startGatewayStack({
      gatewayOptions: {
        env: { LEAF_GATEWAY_AUTH: 'off' },
      },
    });
    try {
      const truncated = '{"workspaceDir":"/tmp/example-workspace/work","budgetDailyCents":50';
      fs.writeFileSync(stack.settingsPath, truncated, 'utf8');

      const res = await fetchJson(`${stack.baseUrl}/api/settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ settings: { theme: 'dark' } }),
      });

      assert.equal(res.status, 409);
      assert.equal((res.body as { code?: string }).code, 'SETTINGS_CORRUPT');
      assert.equal(fs.readFileSync(stack.settingsPath, 'utf8'), truncated);
    } finally {
      await stack.cleanup();
    }
  });
});

interface WireSetting {
  key: string;
  scope?: string;
  value: unknown;
  file: unknown;
  changed?: { value: unknown; at: number; by: string; ignored?: string };
  applies: 'now' | 'new';
}

function findField(
  fields: WireSetting[],
  key: string,
  scope?: string,
): WireSetting | undefined {
  return fields.find((f) => f.key === key && f.scope === scope);
}

describe('P0 F5: /api/settings WireSettings fields + scoped keys, /api/chains & POST /api/ultra 404 degradation', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let uploadsDir: string;
  let settingsPath: string;
  let socketPath: string;
  let kernelDb: ReturnType<typeof openKernelDb>;
  let kernel: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-p0-f5-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    uploadsDir = path.join(tmpDir, 'uploads');
    settingsPath = path.join(tmpDir, 'settings.json');
    socketPath = path.join(tmpDir, 'kernel.sock');

    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    kc = new KernelClient(socketPath);
    await kc.connect();

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      availableModels: ['google/gemini-2.5-pro', 'anthropic/claude-sonnet-4'],
      defaultModel: 'google/gemini-2.5-pro',
      env: { ...process.env, GEMINI_API_KEY: 'AI' + 'za-test-f5' },
      buildId: 'test-build-f5',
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

  it('GET /api/settings returns WireSettings shape with fields[] alongside settings object', async () => {
    const res = await fetchJson(`${baseUrl}/api/settings`);
    assert.equal(res.status, 200);
    assert.ok('fields' in res.body, 'response must include fields for lib/settings.ts:19 check');
    assert.ok(Array.isArray(res.body.fields), 'fields must be an array');
    assert.ok(
      res.body.settings && typeof res.body.settings === 'object' && !Array.isArray(res.body.settings),
      'existing settings object must be preserved',
    );
    assert.deepEqual(res.body.models, ['google/gemini-2.5-pro', 'anthropic/claude-sonnet-4']);
    assert.ok(Array.isArray(res.body.engines));
    assert.ok(Array.isArray(res.body.credentials));

    const file = res.body.file as Record<string, unknown>;
    assert.equal(typeof file.timeZone, 'string');
    assert.equal(typeof file.retries, 'number');
    assert.equal(file.rootModel, 'google/gemini-2.5-pro');

    const channels = res.body.channels as {
      feishu?: boolean;
      editor: { configured: boolean };
    };
    assert.equal(channels.feishu, undefined);
    assert.equal(channels.editor.configured, false);

    const about = res.body.about as {
      build: string | null;
      startedAt: string | null;
      uptimeS: number | null;
      storeBytes: number | null;
      backups: unknown[];
    };
    assert.equal(about.build, 'test-build-f5');
    assert.equal(typeof about.startedAt, 'string');
    assert.equal(typeof about.uptimeS, 'number');
    assert.ok(Array.isArray(about.backups));
  });

  it('persists budget changes without delivering anything to the root inbox', async () => {
    const inbox = kernelDb.raw.prepare("SELECT seq FROM inbox WHERE target_actor_id IN ('root', 'agent1') ORDER BY seq");
    const before = inbox.all();
    for (const [method, body, limit] of [
      ['PUT', { settings: { dailyBudgetCents: 500 } }, 500],
      ['POST', { key: 'dailyBudgetCents', value: 700 }, 700],
      ['POST', { key: 'dailyBudgetCents', value: null }, null],
    ] as const) {
      const saved = await fetchJson(`${baseUrl}/api/settings`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(saved.status, 200);
      const read = await fetchJson(`${baseUrl}/api/settings`);
      assert.equal((read.body.settings as Record<string, unknown>).dailyBudgetCents, limit);
      assert.deepEqual(inbox.all(), before);
    }
  });

  it('POST /api/settings supports ui.skin sync (changed metadata) and null revert', async () => {
    const postRes = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'ui.skin', value: 'slate' }),
    });
    assert.equal(postRes.status, 200);
    assert.equal(postRes.body.ok, true);
    assert.ok(Array.isArray(postRes.body.fields));

    const postField = findField(postRes.body.fields as WireSetting[], 'ui.skin');
    assert.ok(postField, 'ui.skin field must be returned on POST');
    assert.equal(postField.scope, undefined);
    assert.equal(postField.value, 'slate');
    assert.ok(postField.changed, 'ui.skin must include changed metadata for prefs.ts syncSkin()');
    assert.equal(postField.changed.value, 'slate');
    assert.equal(typeof postField.changed.at, 'number');

    const getRes = await fetchJson(`${baseUrl}/api/settings`);
    assert.equal(getRes.status, 200);
    const getField = findField(getRes.body.fields as WireSetting[], 'ui.skin');
    assert.ok(getField);
    assert.equal(getField.value, 'slate');
    assert.ok(getField.changed);

    // Revert with value: null
    const revertRes = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'ui.skin', value: null }),
    });
    assert.equal(revertRes.status, 200);
    const revertedField = findField(revertRes.body.fields as WireSetting[], 'ui.skin');
    assert.equal(revertedField?.changed, undefined);
  });

  it('POST /api/settings preserves body.scope without colliding across models and persists across restart', async () => {
    const m1 = 'google/gemini-2.5-pro';
    const m2 = 'anthropic/claude-sonnet-4';

    for (const payload of [
      { key: 'model.contextWindow', scope: m1, value: 262144 },
      { key: 'model.contextWindow', scope: m2, value: 200000 },
      { key: 'model.maxOutputTokens', scope: m1, value: 16384 },
      { key: 'model.maxOutputTokens', scope: m2, value: 8192 },
    ]) {
      const r = await fetchJson(`${baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 200);
    }

    const getRes = await fetchJson(`${baseUrl}/api/settings`);
    assert.equal(getRes.status, 200);
    const fields = getRes.body.fields as WireSetting[];

    assert.equal(findField(fields, 'model.contextWindow', m1)?.value, 262144);
    assert.equal(findField(fields, 'model.contextWindow', m2)?.value, 200000);
    assert.equal(findField(fields, 'model.maxOutputTokens', m1)?.value, 16384);
    assert.equal(findField(fields, 'model.maxOutputTokens', m2)?.value, 8192);
    assert.equal(findField(fields, 'model.contextWindow', m1)?.applies, 'new');

    // Verify persistence across Gateway restart
    const gw2 = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      availableModels: [m1, m2],
      defaultModel: m1,
    });
    try {
      const afterRestart = await fetchJson(`${gw2.address().url}/api/settings`);
      assert.equal(afterRestart.status, 200);
      const restartedFields = afterRestart.body.fields as WireSetting[];
      assert.equal(findField(restartedFields, 'model.contextWindow', m1)?.value, 262144);
      assert.equal(findField(restartedFields, 'model.contextWindow', m2)?.value, 200000);
      assert.equal(findField(restartedFields, 'model.maxOutputTokens', m1)?.value, 16384);
      assert.equal(findField(restartedFields, 'model.maxOutputTokens', m2)?.value, 8192);
    } finally {
      await gw2.close();
    }

    // Reverting one scoped key leaves the other model intact
    const rev = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'model.contextWindow', scope: m1, value: null }),
    });
    assert.equal(rev.status, 200);
    const revFields = rev.body.fields as WireSetting[];
    assert.equal(findField(revFields, 'model.contextWindow', m1), undefined);
    assert.equal(findField(revFields, 'model.contextWindow', m2)?.value, 200000);
  });

  it('rejects secrets on scoped POST /api/settings (key, scope, or value)', async () => {
    const badKeyScoped = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key: 'openai_api_key',
        scope: 'google/gemini-2.5-pro',
        value: 'not-a-secret-val',
      }),
    });
    assert.equal(badKeyScoped.status, 400);
    assert.equal(badKeyScoped.body.code, 'SECRET_NOT_ALLOWED');

    const badValScoped = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key: 'model.contextWindow',
        scope: 'google/gemini-2.5-pro',
        value: 'sk-' + '1234567890abcdefghij',
      }),
    });
    assert.equal(badValScoped.status, 400);
    assert.equal(badValScoped.body.code, 'SECRET_NOT_ALLOWED');

    const badScope = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key: 'custom.pref',
        scope: 'my_api_key',
        value: 'hello',
      }),
    });
    assert.equal(badScope.status, 400);
    assert.equal(badScope.body.code, 'SECRET_NOT_ALLOWED');

    // B3: camelCase auth/secret keys must also be rejected while safe operational session/refresh keys succeed
    for (const secretKey of [
      'sessionCookie',
      'proxyAuthorization',
      'mySessionKey',
      'userRefreshKey',
      'cacheToken',
    ]) {
      const badCamel = await fetchJson(`${baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: secretKey, value: 'opaque-val-123' }),
      });
      assert.equal(badCamel.status, 400, `Expected 400 SECRET_NOT_ALLOWED for key=${secretKey}`);
      assert.equal(badCamel.body.code, 'SECRET_NOT_ALLOWED');
    }

    for (const safeKey of [
      'session_id',
      'session_timeout_ms',
      'session_ttl_ms',
      'refresh_interval_ms',
      'refresh_ms',
    ]) {
      const okSafe = await fetchJson(`${baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: safeKey, value: 30_000 }),
      });
      assert.equal(okSafe.status, 200, `Expected safe operational key=${safeKey} to be accepted`);
    }
  });

  it('returns 404 for GET /api/chains and POST /api/ultra for clean Console degradation', async () => {
    const chainsRes = await fetchJson(`${baseUrl}/api/chains`);
    assert.equal(chainsRes.status, 404, 'GET /api/chains must 404 so useChains() returns null');
    assert.equal(chainsRes.body.code, 'NOT_FOUND');

    const ultraPost = await fetchJson(`${baseUrl}/api/ultra`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    assert.equal(
      ultraPost.status,
      404,
      'POST /api/ultra must 404 so lib/ultra.ts degrades cleanly to POST /api/say',
    );
    assert.equal(ultraPost.body.code, 'NOT_FOUND');

    // GET /api/ultra and POST /api/ultra/:id are retired and return 404
    const ultraGet = await fetchJson(`${baseUrl}/api/ultra`);
    assert.equal(ultraGet.status, 404);
    assert.equal(ultraGet.body.code, 'NOT_FOUND');

    const ultraSubPost = await fetchJson(`${baseUrl}/api/ultra/run-1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(ultraSubPost.status, 404);
    assert.equal(ultraSubPost.body.code, 'NOT_FOUND');
  });

  it('exposes projectRuntime/rootRuntime defaults, persists agy-cli toggle to settings.json, and rejects invalid runtime modes', async () => {
    const initial = await fetchJson(`${baseUrl}/api/settings`);
    assert.equal(initial.status, 200);
    const fields = initial.body.fields as WireSetting[];
    assert.equal(findField(fields, 'projectRuntime')?.value, 'api');
    assert.equal(findField(fields, 'projectRuntime')?.applies, 'now');
    assert.equal(findField(fields, 'rootRuntime')?.value, 'api');

    // Reject invalid runtime mode on PUT and POST
    const badPut = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { projectRuntime: 'unsupported-cli' } }),
    });
    assert.equal(badPut.status, 400);
    assert.equal(badPut.body.code, 'BAD_REQUEST');

    const badPost = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'runtimeMode', scope: 'proj-1', value: 'bogus' }),
    });
    assert.equal(badPost.status, 400);
    assert.equal(badPost.body.code, 'BAD_REQUEST');

    // Valid PUT persists to settings.json
    const goodPut = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { projectRuntime: 'agy-cli', rootRuntime: 'api' } }),
    });
    assert.equal(goodPut.status, 200);
    assert.equal((goodPut.body.settings as Record<string, unknown>).projectRuntime, 'agy-cli');
    assert.equal((goodPut.body.settings as Record<string, unknown>).rootRuntime, 'api');

    const onDisk = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(onDisk.projectRuntime, 'agy-cli');
    assert.equal(onDisk.rootRuntime, 'api');

    // Valid scoped actor runtime override via POST
    const scoped = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'runtimeMode', scope: 'proj-1', value: 'agy-cli' }),
    });
    assert.equal(scoped.status, 200);
    const scopedField = findField(scoped.body.fields as WireSetting[], 'runtimeMode', 'proj-1');
    assert.equal(scopedField?.value, 'agy-cli');

    // Multi-engine runtime modes (codex-cli, claude-cli, harness) are accepted alongside agy-cli & api
    const multiEnginePut = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { projectRuntime: 'codex-cli', rootRuntime: 'claude-cli' } }),
    });
    assert.equal(multiEnginePut.status, 200);
    assert.equal((multiEnginePut.body.settings as Record<string, unknown>).projectRuntime, 'codex-cli');
    assert.equal((multiEnginePut.body.settings as Record<string, unknown>).rootRuntime, 'claude-cli');

    const harnessPost = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'runtimeMode', scope: 'proj-2', value: 'harness' }),
    });
    assert.equal(harnessPost.status, 200);
    assert.equal(findField(harnessPost.body.fields as WireSetting[], 'runtimeMode', 'proj-2')?.value, 'harness');

    // Cleanly reset back to default 'api'
    const reset = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { projectRuntime: 'api', rootRuntime: 'api' } }),
    });
    assert.equal(reset.status, 200);
  });
});
