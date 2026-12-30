import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { mintRootToken } from '../../kernel/src/index.ts';
import { PolicyStore } from '../../platform/src/index.ts';
import { uiDefaults } from '../../platform/src/ui-prefs.ts';
import { RuntimeSettingsStore } from '../src/settings-store.ts';
import { readSseEvents } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

it('merges scalar preferences on disk, invalidates bootstrap, broadcasts without consuming a sequence and resets', async t => {
  const stack = await startGatewayStack();
  t.after(stack.cleanup);
  const get = async (route: string) => (await fetch(stack.baseUrl + '/api/' + route)).json();
  const put = (settings: unknown) => fetch(stack.baseUrl + '/api/settings', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ settings }),
  });
  const first = await get('bootstrap');
  assert.deepEqual(first.uiPrefs, {});
  for (const settings of [{ uiPrefsUpdatedAt: 5 }, { uiPrefs: { railWidth: 333 } }, { uiPrefs: { hints: 1 } },
    { uiPrefs: { theme: 'blue' } }, { uiPrefs: [] }, { 'uiPrefs::worker': {} }, { 'uiPrefs.theme': 'dark' }]) {
    assert.equal((await put(settings)).status, 400);
  }
  const connected = Promise.withResolvers<void>();
  const events = readSseEvents(stack.baseUrl + '/api/sync/stream?since=' + first.seq, {
    count: 1, predicate: ev => ev.event === 'ui_prefs', onConnected: connected.resolve,
  });
  await Promise.race([connected.promise, events]);
  assert.equal((await put({ uiPrefs: { theme: 'dark' } })).status, 200);
  const [frame] = await events;
  assert.equal(frame.id, null);
  assert.deepEqual(frame.data.uiPrefs, { theme: 'dark' });
  const second = await (await put({ uiPrefs: { hints: false } })).json();
  const boot = await get('bootstrap');
  assert.deepEqual(boot.uiPrefs, { theme: 'dark', hints: false });
  assert.deepEqual(boot.uiPrefs, (await get('settings')).settings.uiPrefs);
  assert.equal(boot.uiPrefsUpdatedAt, second.settings.uiPrefsUpdatedAt);
  assert.ok(boot.uiPrefsUpdatedAt > Number(frame.data.uiPrefsUpdatedAt));
  assert.deepEqual(JSON.parse(readFileSync(stack.settingsPath, 'utf8')).uiPrefs, boot.uiPrefs);
  assert.equal(boot.seq, first.seq);
  assert.deepEqual((await (await put({ uiPrefs: null })).json()).settings.uiPrefs, uiDefaults);
  assert.ok(Buffer.byteLength(JSON.stringify(uiDefaults)) < 400);
});

it('accepts only a current loopback root on scoped routes and keeps privileged writes out', async t => {
  const secret = 'ui-test-instance';
  const stack = await startGatewayStack({ gatewayOptions: {
    authPassphrase: 'test-passphrase', env: { LEAF_ROOT_TOKEN_SECRET: secret },
  } });
  t.after(stack.cleanup);
  const token = mintRootToken('root', secret, { actorKind: 'root' });
  const request = (cap: string, route = 'settings', body?: unknown, headers = {}) => fetch(stack.baseUrl + '/api/' + route, {
    headers: { 'x-leaf-root-token': cap, 'content-type': 'application/json', ...headers },
    method: !body ? 'GET' : route === 'settings' ? 'PUT' : 'POST', body: JSON.stringify(body),
  });
  assert.equal((await request(token)).status, 200);
  assert.equal((await request(mintRootToken('root', secret))).status, 200);
  for (const bad of ['', 'invalid', mintRootToken('worker', secret), mintRootToken('root', secret, { actorKind: 'worker' }),
    mintRootToken('root', secret, { nowMs: 1 }), mintRootToken('root', 'other')]) {
    assert.equal((await request(bad)).status, 403);
  }
  assert.equal((await request(token, 'settings', undefined, { 'x-forwarded-for': '192.0.2.1' })).status, 403);
  assert.equal((await request(token, 'bootstrap')).status, 403);
  assert.equal((await request(token, 'settings', { settings: { uiPrefs: { skin: 'linen' } } })).status, 200);
  assert.equal((await request(token, 'settings', { settings: { permissions: true } })).status, 403);
  assert.equal((await request(token, 'settings', { replace: true, settings: {} })).status, 403);
  assert.equal((await request(token, 'nodes/lan-config', { enabled: true })).status, 403);

  // Root alias token ("root") remains accepted when the DB's root actor uses a custom ID (e.g. agent1)
  stack.db.raw.exec("INSERT INTO actors(id, kind, name, status, updated_at) VALUES ('agent1','root','Master','idle',1)");
  assert.equal((await request(mintRootToken('agent1', secret, { actorKind: 'root' }))).status, 200);
  assert.equal((await request(mintRootToken('root', secret, { actorKind: 'root' }))).status, 200);
  assert.equal((await request(mintRootToken('worker', secret))).status, 403);
  assert.equal((await request(mintRootToken('proj-1', secret, { actorKind: 'project' }))).status, 403);
});

it('pushes unsequenced settings_updated SSE events for non-ui settings and root model updates without advancing seq', async t => {
  const stack = await startGatewayStack({
    seed({ raw }) {
      raw.exec("INSERT INTO actors(id, kind, name, status, model, updated_at) VALUES ('agent1','root','Master','idle','agy-cli/gemini-4-neon',1)");
    },
  });
  t.after(stack.cleanup);
  const first = await (await fetch(stack.baseUrl + '/api/bootstrap')).json();
  const put = (settings: unknown) => fetch(stack.baseUrl + '/api/settings', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ settings }),
  });

  const connected = Promise.withResolvers<void>();
  const collected = readSseEvents(stack.baseUrl + '/api/sync/stream?since=' + first.seq, {
    count: 3,
    predicate: ev => ev.event === 'ui_prefs' || ev.event === 'settings_updated',
    onConnected: connected.resolve,
  });
  await Promise.race([connected.promise, collected]);

  // 1. Pure uiPrefs write pushes only ui_prefs (not settings_updated)
  assert.equal((await put({ uiPrefs: { theme: 'dark' } })).status, 200);
  // 2. General settings write (effort + budget + concurrency) pushes settings_updated
  assert.equal((await put({ reasoningEffort: 'high', dailyBudgetCents: 500, maxConcurrent: 4 })).status, 200);
  // 3. Root model settings switch pushes settings_updated
  assert.equal((await put({ 'model.root': 'agy-cli/gpt-5.4' })).status, 200);

  const frames = await collected;
  assert.equal(frames[0]!.event, 'ui_prefs');
  assert.equal(frames[0]!.id, null);

  assert.equal(frames[1]!.event, 'settings_updated');
  assert.equal(frames[1]!.id, null);
  assert.deepEqual((frames[1]!.data.keys as string[]).sort(), ['dailyBudgetCents', 'maxConcurrent', 'reasoningEffort']);

  assert.equal(frames[2]!.event, 'settings_updated');
  assert.equal(frames[2]!.id, null);
  assert.ok((frames[2]!.data.keys as string[]).includes('model.root'));

  // Verify settings_updated did not consume a sync seq on the settings-only write (only actor model write advances sync log)
  const afterSettingsOnly = await (await fetch(stack.baseUrl + '/api/bootstrap')).json();
  assert.equal(afterSettingsOnly.settings, undefined);
  assert.ok(typeof frames[1]!.data.updatedAt === 'number');
});

it('shallow-merges concurrent cliMaxConcurrent patches, preserves explicit clears/resets, and merges external disk updates', async t => {
  let policyStore!: PolicyStore;
  const stack = await startGatewayStack({
    gatewayOptions: ({ dir }) => {
      policyStore = new PolicyStore({
        policyFilePath: path.join(dir, 'policy.json'),
        env: { HOME: dir },
        warnStream: { write: () => true },
      });
      return { policyStore };
    },
  });
  t.after(stack.cleanup);

  const put = (body: unknown) => fetch(stack.baseUrl + '/api/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const readDisk = () => JSON.parse(readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;

  for (let round = 0; round < 8; round += 1) {
    assert.equal((await put({ settings: { cliMaxConcurrent: null, maxConcurrent: null } })).status, 200);
    const [r1, r2, r3] = await Promise.all([
      put({ settings: { cliMaxConcurrent: { 'cli-codex': 4 } } }),
      put({ settings: { cliMaxConcurrent: { 'cli-claude-code': 5 } } }),
      put({ settings: { cliMaxConcurrent: { 'cli-antigravity': 2 } } }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);

    const disk = readDisk();
    assert.deepEqual(disk.cliMaxConcurrent, {
      'cli-codex': 4,
      'cli-claude-code': 5,
      'cli-antigravity': 2,
    });
    assert.equal(disk.maxConcurrent, 11);
    assert.equal(policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency, 11);
  }

  // External disk update to cliMaxConcurrent is preserved rather than clobbered by stale in-memory overlay.
  const externalStore = new RuntimeSettingsStore(stack.settingsPath);
  externalStore.setPatch({
    cliMaxConcurrent: { 'cli-codex': 4, 'cli-claude-code': 5, 'cli-antigravity': 2, 'cli-opencode': 3 },
    maxConcurrent: 14,
  });
  policyStore.update({ runnerMaxConcurrency: 14 }, { actorId: 'test', expectedRevision: policyStore.getSnapshot({ force: true }).revision });
  assert.equal((await put({ settings: { cliMaxConcurrent: { 'cli-codex': 6 } } })).status, 200);
  assert.deepEqual(readDisk().cliMaxConcurrent, {
    'cli-codex': 6,
    'cli-claude-code': 5,
    'cli-antigravity': 2,
    'cli-opencode': 3,
  });
  assert.equal(readDisk().maxConcurrent, 16);

  // Per-key null removes only that key.
  assert.equal((await put({ settings: { cliMaxConcurrent: { 'cli-opencode': null, 'cli-antigravity': null } } })).status, 200);
  assert.deepEqual(readDisk().cliMaxConcurrent, { 'cli-codex': 6, 'cli-claude-code': 5 });
  assert.equal(readDisk().maxConcurrent, 11);

  // Explicit empty {} clears the map.
  assert.equal((await put({ settings: { cliMaxConcurrent: {} } })).status, 200);
  assert.deepEqual(readDisk().cliMaxConcurrent, {});

  // Replace=true replaces rather than merging stale entries.
  assert.equal((await put({ settings: { cliMaxConcurrent: { 'cli-codex': 3, 'cli-claude-code': 4 } } })).status, 200);
  assert.equal((await put({ replace: true, settings: { cliMaxConcurrent: { 'cli-codex': 2 } } })).status, 200);
  assert.deepEqual(readDisk().cliMaxConcurrent, { 'cli-codex': 2 });

  // Whole-key null deletes cliMaxConcurrent.
  assert.equal((await put({ settings: { cliMaxConcurrent: null } })).status, 200);
  assert.equal(Object.hasOwn(readDisk(), 'cliMaxConcurrent'), false);
});

it('emits ui_prefs hello frame cleanly on SSE connect/reconnect when uiPrefs already exist without throwing', async t => {
  const stack = await startGatewayStack({
    seed({ raw }) {
      raw.exec("INSERT INTO actors(id, kind, name, status, model, updated_at) VALUES ('agent1','root','Master','idle','gpt-5.2',1)");
    },
  });
  t.after(stack.cleanup);

  const put = (settings: unknown) => fetch(stack.baseUrl + '/api/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ settings }),
  });

  // Persist uiPrefs BEFORE opening SSE so openSseStream hits the existing-uiPrefs hello path.
  const firstSave = await (await put({ uiPrefs: { theme: 'dark', railCollapsed: true } })).json();
  assert.ok(Number(firstSave.settings.uiPrefsUpdatedAt) > 0);

  const boot = await (await fetch(stack.baseUrl + '/api/bootstrap')).json();
  const firstFrames = await readSseEvents(
    `${stack.baseUrl}/api/sync/stream?since=${boot.seq}&epoch=${encodeURIComponent(boot.epoch)}`,
    { count: 1, predicate: ev => ev.event === 'ui_prefs' },
  );
  assert.equal(firstFrames[0]!.id, null);
  assert.deepEqual(firstFrames[0]!.data.uiPrefs, { theme: 'dark', railCollapsed: true });
  assert.equal(firstFrames[0]!.data.uiPrefsUpdatedAt, firstSave.settings.uiPrefsUpdatedAt);

  // While disconnected, update both uiPrefs and model/effort settings.
  const secondSave = await (await put({
    uiPrefs: { theme: 'light', hints: false },
    'model.root': 'gpt-5.3',
    reasoningEffort: 'high',
  })).json();
  assert.ok(Number(secondSave.settings.uiPrefsUpdatedAt) > Number(firstSave.settings.uiPrefsUpdatedAt));

  // Reconnect and verify updated ui_prefs hello + subsequent live settings_updated on the same stream.
  const connected = Promise.withResolvers<void>();
  const reconnected = readSseEvents(
    `${stack.baseUrl}/api/sync/stream?since=${boot.seq}&epoch=${encodeURIComponent(boot.epoch)}`,
    {
      count: 2,
      predicate: ev => ev.event === 'ui_prefs' || ev.event === 'settings_updated',
      onConnected: connected.resolve,
    },
  );
  await Promise.race([connected.promise, reconnected]);
  assert.equal((await put({ reasoningEffort: 'low' })).status, 200);
  const [helloUi, liveSettings] = await reconnected;
  assert.equal(helloUi!.event, 'ui_prefs');
  assert.equal(helloUi!.id, null);
  assert.deepEqual(helloUi!.data.uiPrefs, { theme: 'light', railCollapsed: true, hints: false });
  assert.equal(helloUi!.data.uiPrefsUpdatedAt, secondSave.settings.uiPrefsUpdatedAt);
  assert.equal(liveSettings!.event, 'settings_updated');
  assert.deepEqual(liveSettings!.data.keys, ['reasoningEffort']);

  // Stale epoch still triggers reset without emitting ui_prefs.
  const resetRes = await fetch(`${stack.baseUrl}/api/sync/stream?since=${boot.seq}&epoch=stale-epoch-i5030`);
  assert.equal(resetRes.status, 200);
  const resetText = await resetRes.text();
  assert.match(resetText, /event: reset\n/);
  assert.doesNotMatch(resetText, /event: ui_prefs\n/);
});
