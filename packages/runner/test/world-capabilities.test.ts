import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { invalidateCliProbeDiskCache, normalizeCliCatalogId, writeCliProbeDiskCache } from '../../node/src/index.ts';
import { RuntimeRegistry } from '../src/runtime-registry.ts';
import { buildCapabilitySections } from '../src/world-capabilities.ts';
import { buildWorldSnapshotWithDigest } from '../src/world-snapshot.ts';
import { renderWorldFrame } from '../src/world-delta.ts';
import { createTestStore } from './helpers/kernel.ts';

const now = 100_000;
function fixture(t: TestContext) {
  const { dir, db, store, cleanup, dbPath } = createTestStore('leaf-world-cap-');
  t.after(cleanup);
  const env = { HOME: dir, PATH: dir, LEAF_DATA_DIR: dir };
  db.raw.exec(`
    INSERT INTO actors(id,kind,name,status,updated_at) VALUES ('root','root','Root','idle',1);
    INSERT OR REPLACE INTO kernel_meta(key,val,updated_at) VALUES ('runner_capacity','{"totalMaxConcurrency":2}',1);
  `);
  const root = store.actors.get('root')!;
  const settings = (values: object) => fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(values));
  const probe = (id: string, model: string, models: object[], authState = 'authenticated') => {
    const binaryPath = path.join(dir, process.platform === 'win32' ? id + '.exe' : id);
    fs.writeFileSync(binaryPath, 'native', { mode: 0o755 });
    assert.ok(writeCliProbeDiskCache({
      env, cliId: normalizeCliCatalogId(id)!, cwd: dir, binaryPath, now: () => now,
      data: { authState, defaultModel: model, models },
    }).written);
    return binaryPath;
  };
  const snap = (runtimeRegistry?: RuntimeRegistry, nowMs = now, actor = root) =>
    buildWorldSnapshotWithDigest(store, actor, { runtime: { dbPath, env, runtimeRegistry }, nowMs });
  const codex = () => probe('codex', 'gpt-5.4', [{ id: 'gpt-5.3-codex' }, { id: 'o3' }]);
  return { db: db.raw, store, dbPath, settings, probe, snap, codex, dir, root };
}

it('renders authorized, installed and authenticated CLIs only for root and invalidates settings and binary signatures', t => {
  const { settings, snap, codex, probe, root } = fixture(t);
  const bin = codex();
  probe('claude', 'opus', [{ id: 'sonnet' }]);
  probe('agy', 'gemini-3-pro', [], 'unknown');
  const select = (codingCliIds: string[]) => settings({
    rootRuntime: 'codex-cli', worker: 'gpt-5.4', 'desktop.imports': { codingCliIds },
  });
  select(['cli-codex', 'cli-antigravity', 'cli-devin']);
  const first = snap();
  const xml = first.block!;
  assert.match(xml, /<runtimes auto="codex\/gpt-5.4">/);
  assert.match(xml, /<runtime id="codex" slots="2" default_model="gpt-5.4" efforts="minimal\|low\|medium\|high\|xhigh\|max\|persistent" models="gpt-5.3-codex,o3\(low\|medium\|high\)" \/>/);
  assert.doesNotMatch(xml, /\bgoals=/);
  assert.doesNotMatch(xml, /claude|agy|devin|remote_nodes|cachedAt|expiresAt/);
  assert.equal(renderWorldFrame(xml, renderWorldFrame(xml).frame, snap().digest === first.digest).text, '');
  for (const kind of ['worker', 'project'] as const) {
    assert.doesNotMatch(snap(undefined, now, { ...root, kind }).block ?? '', /runtimes|remote_nodes/);
  }
  settings({ rootRuntime: 'codex-cli', cliMaxConcurrent: { 'cli-codex': 1, 'cli-claude-code': 4 } });
  assert.match(snap().block!, /id="codex" slots="1"/);
  assert.match(snap().block!, /id="claude" slots="2"/);
  select(['cli-claude-code']);
  assert.match(snap().block!, /id="claude"/);
  assert.doesNotMatch(snap().block!, /auto=|codex/);
  select([]);
  assert.doesNotMatch(snap().block!, /runtimes/);
  select(['codex']);
  assert.match(snap().block!, /id="codex"/);
  fs.appendFileSync(bin, 'new binary');
  assert.doesNotMatch(snap().block!, /runtimes/);
});

it('honors exact menus, filters disabled/unsafe models, and preserves standalone logins past 5m until invalidated', t => {
  const { settings, snap, probe, dir } = fixture(t);
  settings({ projectRuntime: 'codex', worker: 'gpt-6' });
  probe('codex', 'gpt-5.4', [
    { id: 'gpt-6', effortLevels: ['high', 'max'] }, { id: 'mini', effortLevels: ['low'] },
    { id: 'premium', disabledReason: 'denied' }, { id: '"><invalid' }, { id: 'sk-secret' },
  ]);
  // Also verify shebang-based launchers (5m disk expiresAt) remain advertised past 5m until invalidated
  const claudeBin = path.join(dir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  fs.writeFileSync(claudeBin, '#!/usr/bin/env node\n', { mode: 0o755 });
  assert.ok(writeCliProbeDiskCache({
    env: { HOME: dir, PATH: dir, LEAF_DATA_DIR: dir },
    cliId: 'cli-claude-code',
    cwd: dir,
    binaryPath: claudeBin,
    now: () => now,
    data: { authState: 'authenticated', defaultModel: 'claude-sonnet-4-6', models: [{ id: 'claude-sonnet-4-6' }] },
  }).written);

  const initial = snap().block!;
  assert.match(initial, /default_model="gpt-6" efforts="high\|max" models="mini\(low\)"/);
  assert.doesNotMatch(initial, /\bgoals=/);
  assert.match(initial, /<runtime id="claude" slots="2" default_model="claude-sonnet-4-6"/);
  assert.doesNotMatch(initial, /premium|invalid|secret/);

  const after5Min = snap(undefined, now + 300_001).block!;
  assert.match(after5Min, /id="codex".*default_model="gpt-6"/);
  assert.match(after5Min, /id="claude" slots="2" default_model="claude-sonnet-4-6"/);

  const after1Hour = snap(undefined, now + 3_600_000).block!;
  assert.match(after1Hour, /id="codex".*default_model="gpt-6"/);
  assert.match(after1Hour, /id="claude"/);

  // Explicit auth-failure invalidation removes only the invalidated CLI immediately
  assert.equal(invalidateCliProbeDiskCache({
    cliId: 'cli-codex',
    env: { HOME: dir, PATH: dir, LEAF_DATA_DIR: dir },
    now: () => now + 3_600_001,
  }), true);
  const afterInvalidate = snap(undefined, now + 3_600_001).block!;
  assert.doesNotMatch(afterInvalidate, /id="codex"/);
  assert.match(afterInvalidate, /id="claude"/);
});

it('advertises low|medium|high|xhigh effort levels for agy gemini-4-neon while keeping default_model unchanged', t => {
  const f1 = fixture(t);
  f1.settings({ projectRuntime: 'agy', worker: 'gemini-4-neon' });
  f1.probe('agy', 'gemini-4-neon', [{ id: 'gemini-4-neon' }, { id: 'gemini-4-carbon' }]);
  assert.match(
    f1.snap().block!,
    /<runtime id="agy" slots="2" default_model="gemini-4-neon" efforts="low\|medium\|high\|xhigh" models="gemini-4-carbon\(low\|medium\|high\)" \/>/,
  );

  const f2 = fixture(t);
  f2.settings({ projectRuntime: 'agy', worker: 'claude-opus-5-5' });
  f2.probe('agy', 'claude-opus-5-5', [{ id: 'claude-opus-5-5' }, { id: 'gemini-4-neon' }]);
  assert.match(
    f2.snap().block!,
    /<runtime id="agy" slots="2" default_model="claude-opus-5-5" efforts="low\|medium\|high" models="gemini-4-neon\(low\|medium\|high\|xhigh\)" \/>/,
  );
});

it('keeps CLI model choices out of the API runtime menu', t => {
  const { dir, settings, snap, probe } = fixture(t);
  const cliModel = 'gemini-4-carbon-high';
  probe('agy', cliModel, [{ id: cliModel }]);
  settings({ rootRuntime: 'agy-cli', 'model.root': cliModel });
  assert.doesNotMatch(snap().block!, /<runtime id="api"/);
  fs.writeFileSync(path.join(dir, 'provider-keys.json'), JSON.stringify({
    providers: { gemini: { apiKey: 'fixture', model: 'gemini-api-model' } },
  }), { mode: 0o600 });
  for (const choice of [
    { rootRuntime: 'agy-cli', 'model.root': cliModel },
    { rootRuntime: 'agy-cli', 'model.root': 'agy-cli/' + cliModel },
    { rootRuntime: 'api', projectRuntime: 'agy', worker: cliModel },
    { rootRuntime: 'harness', 'model.root': cliModel },
  ]) {
    settings(choice);
    const block = snap().block!;
    assert.match(block, /<runtime id="agy"/);
    assert.match(block, /<runtime id="api" default_model="gemini\/gemini-api-model"/);
  }
});

it('projects configured API and loopback providers without credentials or invented efforts', t => {
  const { dir, settings, snap } = fixture(t);
  settings({ projectRuntime: 'api', activeProviderKind: 'custom', worker: 'llama3.2:latest' });
  assert.doesNotMatch(snap().block!, /runtimes/);
  const keys = path.join(dir, 'provider-keys.json');
  fs.writeFileSync(keys, JSON.stringify({ providers: { custom: { baseUrl: 'http://localhost:11434' } } }), { mode: 0o600 });
  assert.match(snap().block!, /<runtime id="api" default_model="custom\/llama3.2:latest" \/>/);
  assert.doesNotMatch(snap().block!, /localhost|efforts|remote_nodes/);
  settings({ projectRuntime: 'api', activeProviderKind: 'openai', worker: 'gpt-5.4' });
  fs.writeFileSync(keys, JSON.stringify({ providers: { openai: { apiKey: 'private-value' } } }), { mode: 0o600 });
  assert.match(snap().block!, /<runtimes auto="api:openai\/gpt-5.4">/);
  assert.match(snap().block!, /default_model="openai\/gpt-5.4" efforts="none\|minimal\|low\|medium\|high\|xhigh"/);
  assert.doesNotMatch(snap().block!, /private-value|max|persistent/);
});

it('retains a static rate_limited marker only for full long 429 cooldowns and hides auth/fatal pools', t => {
  const { settings, snap, codex, dir, db } = fixture(t);
  settings({ projectRuntime: 'codex', worker: 'gpt-5.4' });
  codex();
  const registry = new RuntimeRegistry({
    now: () => now, validateIsolation: false,
    profiles: [3, 4].map((maxConcurrency, i) => ({
      id: 'private-' + i, agentType: 'codex', maxConcurrency, enabled: true, weight: 1, seedHomeDir: dir,
    })),
  });
  const first = snap(registry);
  assert.match(first.block!, /id="codex" slots="7"/);
  db.exec("INSERT INTO engine_health(engine,state,updated_at) VALUES ('pool:codex','halted_fatal',1)");
  assert.doesNotMatch(snap(registry).block!, /codex|runtimes/);
  db.exec("UPDATE engine_health SET state='healthy'");
  registry.recordRateLimit429('private-0', { retryAfterMs: 120_000 });
  assert.equal(snap(registry).digest, first.digest);
  registry.recordRateLimit429('private-1', { retryAfterMs: 120_000 });
  const limited = snap(registry);
  assert.match(limited.block!, /id="codex".* status="rate_limited"/);
  assert.doesNotMatch(limited.block!, /private|120000|cooldown|retry|until/);
  assert.equal(snap(registry, now + 60_000).digest, limited.digest);
  assert.equal(snap(registry, now + 60_001).digest, first.digest);
  registry.recordAccountFatal403('private-0', { reason: 'fatal' });
  registry.recordAuthExpired('private-1', {});
  assert.doesNotMatch(snap(registry).block!, /codex|runtimes/);
});

it('counts only authorized CLI slots and canonical API or local runtimes on remote nodes', t => {
  const { settings, db, snap } = fixture(t);
  const ids = ['api', 'ollama', 'lm-studio', 'codex-cli', 'lm_studio', 'rt-ollama', 'rt-lmstudio', 'vllm', 'custom'];
  db.prepare(`INSERT INTO nodes(node_id,os,arch,status,runtimes_json,capabilities_json,transport_mode,last_heartbeat_at,updated_at)
    VALUES ('remote','linux','x64','online',?,'[]','remote-cas',1,1)`).run(
    JSON.stringify(ids.map(agentType => ({ agentType, maxConcurrency: 2, health: 'healthy' }))),
  );
  settings({ 'desktop.imports': { codingCliIds: [] } });
  assert.match(snap().block!, /clis="api,lmstudio,ollama" slots="6"/);
  settings({ 'desktop.imports': { codingCliIds: ['cli-codex'] } });
  assert.match(snap().block!, /clis="api,codex,lmstudio,ollama" slots="8"/);
});

it('keeps node heartbeats and free slots out of digest and removes only remote_nodes on disconnect', t => {
  const { settings, db, snap, codex, root } = fixture(t);
  settings({ projectRuntime: 'codex', worker: 'gpt-5.4' });
  codex();
  const beat = (n: number, id = 'mac', mode = 'remote-cas') => db.prepare(`
    INSERT OR REPLACE INTO nodes(node_id,os,arch,status,runtimes_json,capabilities_json,
      transport_mode,owner_conn_id,last_heartbeat_at,updated_at)
    VALUES (?,'darwin','arm64','online',?,?,?,?,?,?)`).run(id,
      JSON.stringify([{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: n % 5, health: 'healthy' }]),
      JSON.stringify(n % 2 ? ['macos', 'a&b'] : ['a&b', 'macos']), mode, 'secret-' + n, n, n);
  beat(0, 'local', 'local-fs');
  assert.doesNotMatch(snap().block!, /remote_nodes/);
  beat(0);
  const first = snap();
  assert.match(first.block!, /<node id="mac" platform="darwin\/arm64" clis="codex" slots="4" caps="a&amp;b,macos" \/>/);
  assert.doesNotMatch(first.block!, /secret|heartbeat|local|availableConcurrency/);
  assert.doesNotMatch(snap(undefined, now, { ...root, kind: 'worker' }).block ?? '', /remote_nodes/);
  for (let i = 1; i <= 100; i++) {
    beat(i);
    assert.equal(snap().digest, first.digest);
  }
  settings({ 'desktop.imports': { codingCliIds: [] } });
  assert.doesNotMatch(snap().block!, /remote_nodes|runtimes/);
  settings({ projectRuntime: 'codex', worker: 'gpt-5.4' });
  db.exec("UPDATE nodes SET status='offline' WHERE node_id='mac'");
  const delta = renderWorldFrame(snap().block!, renderWorldFrame(first.block!).frame).text;
  assert.match(delta, /<remove section="remote_nodes" \/>/);
  assert.doesNotMatch(delta, /<runtimes/);
});

it('surfaces remote node app_version and node_sha alongside host build identity in remote_nodes and pushes world-delta on upgrade', t => {
  const { settings, db, store, dbPath, codex, root, dir } = fixture(t);
  settings({ projectRuntime: 'codex', worker: 'gpt-5.4' });
  codex();
  const hostEnv = {
    HOME: dir,
    PATH: dir,
    LEAF_DATA_DIR: dir,
    LEAF_APP_VERSION: '0.1.2',
    LEAF_DESKTOP_BUILD_SHA: '9796b76d',
  };
  const snapWithHost = () =>
    buildWorldSnapshotWithDigest(store, root, { runtime: { dbPath, env: hostEnv }, nowMs: now });

  db.prepare(`
    INSERT OR REPLACE INTO nodes(node_id,os,arch,status,runtimes_json,capabilities_json,
      transport_mode,app_version,node_sha,last_heartbeat_at,updated_at)
    VALUES ('mac-lagging','darwin','arm64','online',?,?,'remote-cas','0.1.1','20261220sha',1,1)
  `).run(
    JSON.stringify([{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }]),
    JSON.stringify(['macos']),
  );

  // Direct buildCapabilitySections without runtime ctx still includes app_version and node_sha
  const rawSections = buildCapabilitySections(db, undefined, {}, null, v => String(v ?? ''));
  assert.equal(rawSections.length, 1);
  assert.match(rawSections[0]!, /app_version="0\.1\.1"/);
  assert.match(rawSections[0]!, /node_sha="20261220sha"/);

  // Full root <world> snapshot includes host_version/host_sha on <remote_nodes> and node app_version/node_sha
  const storeSnap1 = snapWithHost();
  assert.match(storeSnap1.block!, /<remote_nodes host_version="0\.1\.2" host_sha="9796b76d">/);
  assert.match(
    storeSnap1.block!,
    /<node id="mac-lagging" platform="darwin\/arm64" app_version="0\.1\.1" node_sha="20261220sha" clis="codex" slots="2" caps="macos" \/>/,
  );

  // Upgrading the remote node invalidates digest and emits a <world-delta> update for remote_nodes
  db.prepare(`UPDATE nodes SET app_version = '0.1.2', node_sha = '9796b76d' WHERE node_id = 'mac-lagging'`).run();
  const storeSnap2 = snapWithHost();
  assert.notEqual(storeSnap2.digest, storeSnap1.digest);
  const upgradeDelta = renderWorldFrame(
    storeSnap2.block!,
    renderWorldFrame(storeSnap1.block!).frame,
    storeSnap2.digest === storeSnap1.digest,
  ).text;
  assert.match(upgradeDelta, /app_version="0\.1\.2" node_sha="9796b76d"/);
});

it('filters <world> capabilities consistently with canonical engine_health aliases while isolating CLI vs API channels', t => {
  const { dir, db, settings, probe, snap } = fixture(t);
  const keys = path.join(dir, 'provider-keys.json');
  probe('claude', 'claude-opus-4-6', []);

  // 1. CLI cross-prefix halt aliases hide claude CLI without hiding api:anthropic
  settings({ projectRuntime: 'api', activeProviderKind: 'anthropic', worker: 'claude-opus-4-6' });
  fs.writeFileSync(keys, JSON.stringify({ providers: { anthropic: { apiKey: 'sk-' + 'ant-test' } } }), { mode: 0o600 });
  const bothHealthy = snap().block!;
  assert.match(bothHealthy, /id="claude"/);
  assert.match(bothHealthy, /id="api" default_model="anthropic\/claude-opus-4-6"/);

  for (const cliHaltKey of ['pool:claude', 'delegate:claude', 'claude-cli', 'cli:claude']) {
    db.exec('DELETE FROM engine_health');
    db.prepare(`INSERT INTO engine_health(engine,state,updated_at) VALUES (?,'halted_fatal',1)`).run(cliHaltKey);
    const block = snap().block!;
    assert.doesNotMatch(block, /id="claude"/, `${cliHaltKey} must hide claude CLI runtime`);
    assert.match(block, /id="api" default_model="anthropic\/claude-opus-4-6"/, `${cliHaltKey} must NOT hide api:anthropic`);
  }

  // 2. Bare API model / vendor alias halt hides api:anthropic without hiding claude CLI
  for (const apiHaltKey of ['api:anthropic', 'anthropic/claude-opus-4-6', 'claude-opus-4-6']) {
    db.exec('DELETE FROM engine_health');
    db.prepare(`INSERT INTO engine_health(engine,state,updated_at) VALUES (?,'halted_fatal',1)`).run(apiHaltKey);
    const block = snap().block!;
    assert.match(block, /id="claude"/, `${apiHaltKey} must NOT hide claude CLI`);
    assert.doesNotMatch(block, /id="api"/, `${apiHaltKey} must hide api:anthropic`);
  }

  // 3. google/* / api:google / gemini-* aliases hide api:gemini, but never hide custom relay
  settings({ projectRuntime: 'api', activeProviderKind: 'gemini', worker: 'google/gemini-2.5-pro' });
  fs.writeFileSync(keys, JSON.stringify({ providers: { gemini: { apiKey: 'AI' + 'za-test' } } }), { mode: 0o600 });
  assert.match(snap().block!, /id="api" default_model="gemini\/gemini-2\.5-pro"/);
  for (const gemHaltKey of ['api:gemini', 'api:google', 'google/gemini-2.5-pro', 'gemini-2.5-pro']) {
    db.exec('DELETE FROM engine_health');
    db.prepare(`INSERT INTO engine_health(engine,state,updated_at) VALUES (?,'halted_fatal',1)`).run(gemHaltKey);
    const block = snap().block!;
    assert.doesNotMatch(block, /id="api"/, `${gemHaltKey} must hide api:gemini`);
  }

  settings({ projectRuntime: 'api', activeProviderKind: 'custom', worker: 'google/gemini-2.5-pro' });
  fs.writeFileSync(keys, JSON.stringify({ providers: { custom: { baseUrl: 'http://localhost:11434' } } }), { mode: 0o600 });
  db.exec("DELETE FROM engine_health; INSERT INTO engine_health(engine,state,updated_at) VALUES ('api:gemini','halted_fatal',1)");
  assert.match(snap().block!, /id="api" default_model="custom\/google\/gemini-2\.5-pro"/);
});
